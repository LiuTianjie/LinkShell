package expo.modules.linkscreen

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Process
import android.os.SystemClock
import androidx.core.content.ContextCompat
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Full-duplex phone microphone capturer for Android using `VOICE_COMMUNICATION` + hardware
 * AcousticEchoCanceler / NoiseSuppressor / AutomaticGainControl, encoding 48 kHz mono 20 ms
 * frames as Opus (`codec = 3`) with PCM16 Mono (`codec = 4`) fallback.
 */
internal class ScreenMicCapturerAndroid(
  private val context: Context,
  private val onPacket: (ByteArray) -> Unit,
  private val onLevel: (Double) -> Unit,
  private val onPermissionDenied: () -> Unit,
) {
  companion object {
    private const val SAMPLE_RATE = ScreenAudioSpec.SAMPLE_RATE
    private const val FRAME_SAMPLES = ScreenAudioSpec.FRAME_SAMPLES // 960 = 20ms
    private const val FRAME_BYTES = FRAME_SAMPLES * 2 // 1920 bytes mono PCM16
    private const val OPUS_BITRATE = 32_000
    private const val VAD_THRESHOLD = 0.005
    private const val VAD_HANGOVER_MS = 400L
    private const val MAX_CONSECUTIVE_EMPTY_OPUS_OUTPUTS = 10
  }

  private sealed class OpusEncodeResult {
    data class Packets(val frames: List<ByteArray>) : OpusEncodeResult()
    object Priming : OpusEncodeResult()
    object Failed : OpusEncodeResult()
  }

  private val running = AtomicBoolean(false)
  private val transmitting = AtomicBoolean(false)
  @Volatile private var handsfree = false

  private var thread: Thread? = null
  private var previousAudioMode: Int? = null
  @Volatile private var seq = 0
  @Volatile private var timestampMs = 0L

  fun updateState(enabled: Boolean, mode: String, talking: Boolean) {
    val isHandsfree = mode == "handsfree"
    handsfree = isHandsfree
    val shouldTransmit = enabled && (isHandsfree || talking)
    transmitting.set(shouldTransmit)
    if (!shouldTransmit) {
      onLevel(0.0)
    }
    if (enabled) {
      startIfNeeded()
    } else {
      stop()
    }
  }

  private fun startIfNeeded() {
    if (running.get()) return
    val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    if (!granted) {
      transmitting.set(false)
      onPermissionDenied()
      return
    }
    if (!running.compareAndSet(false, true)) return

    val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    if (audioManager != null) {
      runCatching {
        if (previousAudioMode == null) previousAudioMode = audioManager.mode
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      }
    }

    val worker = Thread({
      runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
      captureLoop()
    }, "LinkShellMicCapture")
    thread = worker
    worker.start()
  }

  fun stop() {
    transmitting.set(false)
    if (!running.compareAndSet(true, false)) {
      restoreAudioMode()
      return
    }
    val worker = thread
    thread = null
    if (worker != null && worker !== Thread.currentThread()) {
      runCatching { worker.join(500L) }
    }
    restoreAudioMode()
    onLevel(0.0)
  }

  private fun restoreAudioMode() {
    val prev = previousAudioMode ?: return
    previousAudioMode = null
    val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    runCatching { audioManager.mode = prev }
  }

  private fun captureLoop() {
    val minBuf = AudioRecord.getMinBufferSize(
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
    )
    if (minBuf <= 0) {
      running.set(false)
      return
    }
    val bufferSize = maxOf(minBuf, FRAME_BYTES * 4)
    val record = runCatching {
      AudioRecord(
        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
        SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        bufferSize,
      )
    }.getOrNull()
    if (record == null || record.state != AudioRecord.STATE_INITIALIZED) {
      runCatching { record?.release() }
      running.set(false)
      return
    }

    var aec: AcousticEchoCanceler? = null
    var ns: NoiseSuppressor? = null
    var agc: AutomaticGainControl? = null
    var opusEncoder: MediaCodec? = null
    var opusFailed = false

    try {
      val sessionId = record.audioSessionId
      if (AcousticEchoCanceler.isAvailable()) {
        aec = runCatching { AcousticEchoCanceler.create(sessionId)?.apply { enabled = true } }.getOrNull()
      }
      if (NoiseSuppressor.isAvailable()) {
        ns = runCatching { NoiseSuppressor.create(sessionId)?.apply { enabled = true } }.getOrNull()
      }
      if (AutomaticGainControl.isAvailable()) {
        agc = runCatching { AutomaticGainControl.create(sessionId)?.apply { enabled = true } }.getOrNull()
      }

      opusEncoder = createOpusEncoder()
      if (opusEncoder == null) opusFailed = true

      record.startRecording()
      val pcmBytes = ByteArray(FRAME_BYTES)
      var vadHangoverUntil = 0L
      var lastLevelAt = 0L
      var consecutiveEmptyOpus = 0
      var opusInputPtsMs = 0L
      // Preserve monotonic `seq` and `timestampMs` across capture restarts so the receiver never
      // drops a subsequent utterance as a late duplicate.
      if (seq > 0 || timestampMs > 0L) {
        timestampMs += 20L
      }

      while (running.get()) {
        var offset = 0
        while (offset < FRAME_BYTES && running.get()) {
          val read = record.read(pcmBytes, offset, FRAME_BYTES - offset)
          if (read <= 0) break
          offset += read
        }
        if (offset < FRAME_BYTES || !running.get()) continue
        if (!transmitting.get()) continue

        val rms = computePcm16Rms(pcmBytes)
        val now = SystemClock.elapsedRealtime()
        val bypassVad = !handsfree
        val shouldSend = if (bypassVad) {
          true
        } else {
          if (rms >= VAD_THRESHOLD) vadHangoverUntil = now + VAD_HANGOVER_MS
          now <= vadHangoverUntil
        }

        if (now - lastLevelAt >= 60L) {
          lastLevelAt = now
          onLevel(if (shouldSend) min(1.0, rms * 8.0) else 0.0)
        }
        if (!shouldSend) continue

        var sentOpus = false
        if (!opusFailed && opusEncoder != null) {
          val ptsMs = opusInputPtsMs
          opusInputPtsMs += 20L
          when (val encoded = encodeOpusFrame(opusEncoder, pcmBytes, ptsMs)) {
            is OpusEncodeResult.Packets -> {
              consecutiveEmptyOpus = 0
              for (frame in encoded.frames) {
                emitPacket(ScreenAudioSpec.CODEC_OPUS_MONO, frame)
              }
              sentOpus = true
            }
            OpusEncodeResult.Priming -> {
              consecutiveEmptyOpus += 1
              if (consecutiveEmptyOpus > MAX_CONSECUTIVE_EMPTY_OPUS_OUTPUTS) {
                opusFailed = true
                runCatching { opusEncoder?.stop() }
                runCatching { opusEncoder?.release() }
                opusEncoder = null
              } else {
                // Initial MediaCodec lookahead / CODEC_CONFIG priming produces no audio payload yet.
                sentOpus = true
              }
            }
            OpusEncodeResult.Failed -> {
              opusFailed = true
              runCatching { opusEncoder?.stop() }
              runCatching { opusEncoder?.release() }
              opusEncoder = null
            }
          }
        }
        if (!sentOpus) {
          emitPacket(ScreenAudioSpec.CODEC_PCM16_MONO, pcmBytes.copyOf())
        }
      }
    } finally {
      runCatching { record.stop() }
      runCatching { record.release() }
      runCatching { aec?.release() }
      runCatching { ns?.release() }
      runCatching { agc?.release() }
      runCatching { opusEncoder?.stop() }
      runCatching { opusEncoder?.release() }
      running.set(false)
    }
  }

  private fun createOpusEncoder(): MediaCodec? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    return runCatching {
      val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
      val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, SAMPLE_RATE, 1).apply {
        setInteger(MediaFormat.KEY_BIT_RATE, OPUS_BITRATE)
        setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, FRAME_BYTES * 2)
      }
      codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()
      codec
    }.getOrNull()
  }

  private fun encodeOpusFrame(codec: MediaCodec, pcmBytes: ByteArray, ptsMs: Long): OpusEncodeResult {
    return try {
      val inIdx = codec.dequeueInputBuffer(5_000L)
      if (inIdx >= 0) {
        val inBuf = codec.getInputBuffer(inIdx) ?: return OpusEncodeResult.Failed
        inBuf.clear()
        inBuf.put(pcmBytes)
        codec.queueInputBuffer(inIdx, 0, pcmBytes.size, ptsMs * 1000L, 0)
      }
      val info = MediaCodec.BufferInfo()
      val frames = ArrayList<ByteArray>(2)
      var timeoutUs = 2_000L
      while (true) {
        val outIdx = codec.dequeueOutputBuffer(info, timeoutUs)
        if (outIdx >= 0) {
          try {
            val outBuf = codec.getOutputBuffer(outIdx)
            val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
            if (outBuf != null && info.size > 0 && !isConfig) {
              outBuf.position(info.offset)
              outBuf.limit(info.offset + info.size)
              val out = ByteArray(info.size)
              outBuf.get(out)
              frames.add(out)
            }
          } finally {
            codec.releaseOutputBuffer(outIdx, false)
          }
          if (frames.isNotEmpty()) {
            timeoutUs = 0L
          }
        } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          continue
        } else {
          break
        }
      }
      if (frames.isNotEmpty()) OpusEncodeResult.Packets(frames) else OpusEncodeResult.Priming
    } catch (_: Throwable) {
      OpusEncodeResult.Failed
    }
  }

  private fun emitPacket(codec: Int, payload: ByteArray) {
    val packet = ByteArray(ScreenAudioSpec.HEADER_BYTES + payload.size)
    val currentSeq = seq and 0xFFFF
    seq = (seq + 1) and 0xFFFF
    val ts = timestampMs
    timestampMs += 20L
    packet[0] = ScreenAudioSpec.VERSION.toByte()
    packet[1] = codec.toByte()
    packet[2] = ((currentSeq ushr 8) and 0xFF).toByte()
    packet[3] = (currentSeq and 0xFF).toByte()
    packet[4] = ((ts ushr 24) and 0xFF).toByte()
    packet[5] = ((ts ushr 16) and 0xFF).toByte()
    packet[6] = ((ts ushr 8) and 0xFF).toByte()
    packet[7] = (ts and 0xFF).toByte()
    System.arraycopy(payload, 0, packet, ScreenAudioSpec.HEADER_BYTES, payload.size)
    onPacket(packet)
  }

  private fun computePcm16Rms(pcmBytes: ByteArray): Double {
    val samples = pcmBytes.size / 2
    if (samples <= 0) return 0.0
    val buf = ByteBuffer.wrap(pcmBytes).order(ByteOrder.LITTLE_ENDIAN)
    var sumSq = 0.0
    for (i in 0 until samples) {
      val norm = buf.short.toDouble() / 32768.0
      sumSq += norm * norm
    }
    return sqrt(sumSq / samples)
  }
}
