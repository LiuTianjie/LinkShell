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
  if (codec != ScreenAudioSpec.CODEC_OPUS && codec != ScreenAudioSpec.CODEC_PCM16) return null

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
      val out = advancePastGap()
      return PushOutcome(ready = out, needsDrainTimer = buffered.isNotEmpty())
    }
    return PushOutcome(ready = emptyList(), needsDrainTimer = buffered.isNotEmpty())
  }

  fun advancePastGap(): List<ScreenAudioPacketData> {
    val expected = nextExpectedSeq
    if (expected < 0 || buffered.isEmpty()) return emptyList()
    var earliestSeq = -1
    var earliestDiff = Int.MAX_VALUE
    for (seq in buffered.keys) {
      val d = ScreenAudioSpec.seqDiff(seq, expected)
      if (d < earliestDiff) {
        earliestDiff = d
        earliestSeq = seq
      }
    }
    if (earliestSeq < 0) return emptyList()
    nextExpectedSeq = earliestSeq
    val out = ArrayList<ScreenAudioPacketData>(buffered.size)
    drainConsecutiveInto(out)
    return out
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
 * Decodes screen audio packets (Opus or PCM16 stereo at 48kHz) and plays them on a low-latency
 * AudioTrack off a dedicated audio thread so signaling and UI never stall.
 */
internal class ScreenAudioPlayerAndroid(initialMuted: Boolean = true) {
  companion object {
    private const val OPUS_INITIAL_RETRY_MS = 250L
    private const val OPUS_MAX_RETRY_MS = 5_000L
  }

  private val muted = AtomicBoolean(initialMuted)
  private val stopped = AtomicBoolean(false)
  private val pendingCount = AtomicInteger(0)
  private val voiceMode = AtomicBoolean(false)
  private val ducked = AtomicBoolean(false)

  private val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread({
      runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }
      runnable.run()
    }, "LinkShellScreenAudio").apply {
      isDaemon = true
    }
  }

  private var audioTrack: AudioTrack? = null
  private var opusDecoder: MediaCodec? = null
  private var opusConsecutiveErrors = 0
  private var opusRetryAfterMs = 0L
  private val reorderBuffer = ScreenAudioReorderBuffer()
  private var reorderDrainFuture: ScheduledFuture<*>? = null
  private var trackSampleRate = ScreenAudioSpec.SAMPLE_RATE
  private var trackChannels = ScreenAudioSpec.CHANNELS
  private var trackVoiceMode = false

  fun isMuted(): Boolean = muted.get()

  /** Switches AudioTrack to USAGE_VOICE_COMMUNICATION while phone mic is active so Android DSP AEC sees it. */
  fun setVoiceCommunicationMode(enabled: Boolean) {
    val prev = voiceMode.getAndSet(enabled)
    if (prev == enabled || stopped.get() || executor.isShutdown) return
    runCatching {
      executor.execute {
        if (stopped.get()) return@execute
        releaseTrack()
        opusConsecutiveErrors = 0
        opusRetryAfterMs = 0L
        if (!muted.get()) ensureTrackStarted(trackSampleRate, trackChannels)
      }
    }
  }

  fun setDucking(duck: Boolean) {
    val prev = ducked.getAndSet(duck)
    if (prev == duck || stopped.get() || executor.isShutdown) return
    runCatching {
      executor.execute {
        if (stopped.get()) return@execute
        val gain = if (duck) 0.25f else 1.0f
        runCatching { audioTrack?.setVolume(gain) }
      }
    }
  }

  fun setMuted(value: Boolean) {
    val previous = muted.getAndSet(value)
    if (previous == value || stopped.get() || executor.isShutdown) return
    try {
      executor.execute {
        if (stopped.get()) return@execute
        if (value) {
          pauseAndFlush()
        } else {
          opusConsecutiveErrors = 0
          opusRetryAfterMs = 0L
          ensureTrackStarted()
        }
      }
    } catch (_: Throwable) {
    }
  }

  fun enqueue(rawPacket: ByteArray) {
    if (stopped.get() || muted.get()) return
    if (rawPacket.size <= ScreenAudioSpec.HEADER_BYTES || rawPacket.size > ScreenAudioSpec.MAX_PACKET_BYTES) {
      return
    }
    // Bound queued audio tasks so transient cellular spikes drop stale packets instead of growing latency.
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

  fun stop() {
    if (!stopped.compareAndSet(false, true)) return
    muted.set(true)
    try {
      executor.execute {
        resetJitterBuffer()
        releaseOpus()
        releaseTrack()
      }
      executor.shutdown()
    } catch (_: Throwable) {
    }
  }

  private fun handlePacket(packet: ScreenAudioPacketData) {
    val outcome = reorderBuffer.push(packet)
    if (outcome.flushDecoder) {
      runCatching { opusDecoder?.flush() }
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
          val drained = reorderBuffer.advancePastGap()
          for (ordered in drained) {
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
  }

  private fun playOrderedPacket(packet: ScreenAudioPacketData) {
    if (stopped.get() || muted.get()) return
    when (packet.codec) {
      ScreenAudioSpec.CODEC_PCM16 -> {
        val track = ensureTrackStarted(ScreenAudioSpec.SAMPLE_RATE, ScreenAudioSpec.CHANNELS) ?: return
        writePcm(track, packet.payload)
      }
      ScreenAudioSpec.CODEC_OPUS -> decodeAndPlayOpus(packet)
    }
  }

  private fun decodeAndPlayOpus(packet: ScreenAudioPacketData) {
    val codec = ensureOpusDecoder() ?: return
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
          outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
            val format = codec.outputFormat
            val rate = if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
              format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            } else {
              ScreenAudioSpec.SAMPLE_RATE
            }
            val ch = if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
              format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            } else {
              ScreenAudioSpec.CHANNELS
            }
            ensureTrackStarted(rate, ch)
          }
          outIndex >= 0 -> {
            try {
              val outBuffer = codec.getOutputBuffer(outIndex)
              if (outBuffer != null && info.size > 0) {
                opusConsecutiveErrors = 0
                opusRetryAfterMs = 0L
                val track = ensureTrackStarted(trackSampleRate, trackChannels)
                if (track != null) {
                  outBuffer.position(info.offset)
                  outBuffer.limit(info.offset + info.size)
                  val pcm = ByteArray(info.size)
                  outBuffer.get(pcm)
                  writePcm(track, pcm)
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
      // Release and back off exponentially on MediaCodec failure so transient OEM/audio-server
      // resets recover automatically without permanently silencing Opus or spinning.
      releaseOpus()
      recordOpusFailure()
    }
  }

  private fun recordOpusFailure() {
    opusConsecutiveErrors += 1
    val shift = minOf(opusConsecutiveErrors - 1, 5)
    val delayMs = minOf(OPUS_MAX_RETRY_MS, OPUS_INITIAL_RETRY_MS shl shift)
    opusRetryAfterMs = SystemClock.elapsedRealtime() + delayMs
  }

  private fun writePcm(initialTrack: AudioTrack, pcm: ByteArray) {
    if (pcm.isEmpty() || muted.get() || stopped.get()) return
    var track = initialTrack
    var retriedAfterDeadObject = false
    runCatching {
      var offset = 0
      while (offset < pcm.size && !muted.get() && !stopped.get()) {
        val written = track.write(pcm, offset, pcm.size - offset, AudioTrack.WRITE_BLOCKING)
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
    if (stopped.get() || muted.get()) return null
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
        existing.setVolume(if (ducked.get()) 0.25f else 1.0f)
        if (existing.playState != AudioTrack.PLAYSTATE_PLAYING) {
          existing.play()
        }
        true
      }.getOrDefault(false)
      if (ok) return existing
      // Dead or invalidated AudioTrack: tear down and recreate below.
      releaseTrack()
    } else if (existing != null) {
      releaseTrack()
    }
    val channelMask = if (channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
    val minBufferBytes = AudioTrack.getMinBufferSize(sampleRate, channelMask, AudioFormat.ENCODING_PCM_16BIT)
    if (minBufferBytes <= 0) return null
    val frameBytes = channels * 2
    val targetBufferBytes = maxOf(minBufferBytes, ScreenAudioSpec.FRAME_SAMPLES * frameBytes * 4)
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
      builtTrack.setVolume(if (ducked.get()) 0.25f else 1.0f)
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

  private fun pauseAndFlush() {
    resetJitterBuffer()
    runCatching {
      audioTrack?.pause()
      audioTrack?.flush()
    }
    runCatching {
      opusDecoder?.flush()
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
