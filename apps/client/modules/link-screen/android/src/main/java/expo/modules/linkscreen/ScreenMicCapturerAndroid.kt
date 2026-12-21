package expo.modules.linkscreen

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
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
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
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
  private val onCaptureError: () -> Unit = {},
  private val isAiSpeaking: () -> Boolean = { false },
) {
  companion object {
    private const val SAMPLE_RATE = ScreenAudioSpec.SAMPLE_RATE
    private const val FRAME_SAMPLES = ScreenAudioSpec.FRAME_SAMPLES // 960 = 20ms
    private const val FRAME_BYTES = FRAME_SAMPLES * 2 // 1920 bytes mono PCM16
    private const val OPUS_BITRATE = 32_000
    private const val VAD_THRESHOLD = 0.005
    private const val VAD_HANGOVER_MS = 400L
    private const val MAX_CONSECUTIVE_EMPTY_OPUS_OUTPUTS = 10
    private const val MAX_CONSECUTIVE_READ_ERRORS = 25
    private const val MAX_OPUS_RECREATIONS = 2
  }

  private sealed class OpusEncodeResult {
    data class Packets(val frames: List<ByteArray>) : OpusEncodeResult()
    object Priming : OpusEncodeResult()
    object Failed : OpusEncodeResult()
  }

  private val running = AtomicBoolean(false)
  private val transmitting = AtomicBoolean(false)
  private val generation = AtomicLong(0L)
  @Volatile private var handsfree = true
  @Volatile private var workerThread: Thread? = null

  private val recordLock = Any()
  private var activeRecord: AudioRecord? = null

  private val audioStateLock = Any()
  private var audioModeConfigured = false
  private var previousAudioMode: Int? = null
  private var previousSpeakerphoneOn: Boolean? = null
  private var startedBluetoothSco = false
  private var setCommunicationDevice = false
  private var audioFocusRequest: Any? = null
  private var legacyAudioFocusGranted = false

  // Single-threaded capture executor serializes AudioRecord stop/release and start so `stop()`
  // never blocks the signaling/input thread with Thread.join().
  private val captureExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread({
      workerThread = Thread.currentThread()
      runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
      runnable.run()
    }, "LinkShellMicCapture").apply {
      isDaemon = true
    }
  }

  @Volatile private var seq = 0
  @Volatile private var timestampMs = 0L

  fun updateState(enabled: Boolean, mode: String, talking: Boolean) {
    val isHandsfree = mode != "ptt"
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
    if (running.get() || captureExecutor.isShutdown) return
    val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    if (!granted) {
      transmitting.set(false)
      onPermissionDenied()
      return
    }
    if (!running.compareAndSet(false, true)) return
    val myGen = generation.incrementAndGet()
    try {
      captureExecutor.execute {
        captureLoop(myGen)
      }
    } catch (_: RejectedExecutionException) {
      running.compareAndSet(true, false)
    }
  }

  /** Non-blocking stop: signals the capture loop and unblocks AudioRecord.read() immediately. */
  fun stop() {
    transmitting.set(false)
    generation.incrementAndGet()
    val wasRunning = running.getAndSet(false)
    synchronized(recordLock) {
      runCatching { activeRecord?.stop() }
    }
    val worker = workerThread
    if (worker != null && worker !== Thread.currentThread()) {
      runCatching { worker.interrupt() }
    }
    if (!wasRunning && !captureExecutor.isShutdown) {
      runCatching {
        captureExecutor.execute {
          if (!running.get()) {
            restoreCommunicationAudio()
          }
        }
      }
    }
    onLevel(0.0)
  }

  /** Stops capture and tears down the background worker executor when the connection closes. */
  fun release() {
    stop()
    runCatching {
      captureExecutor.execute {
        restoreCommunicationAudio()
      }
    }
    runCatching { captureExecutor.shutdown() }
  }

  private fun configureCommunicationAudio() {
    synchronized(audioStateLock) {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      if (!audioModeConfigured) {
        runCatching {
          previousAudioMode = audioManager.mode
          audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
          audioModeConfigured = true
        }
      }
      requestCommunicationAudioFocusLocked(audioManager)
      routeCommunicationOutputLocked(audioManager)
    }
  }

  private fun requestCommunicationAudioFocusLocked(audioManager: AudioManager) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      if (audioFocusRequest != null) return
      runCatching {
        val attrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
          .setAudioAttributes(attrs)
          .setWillPauseWhenDucked(false)
          .build()
        audioManager.requestAudioFocus(req)
        audioFocusRequest = req
      }
    } else if (!legacyAudioFocusGranted) {
      runCatching {
        @Suppress("DEPRECATION")
        val granted = audioManager.requestAudioFocus(
          null,
          AudioManager.STREAM_VOICE_CALL,
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK,
        ) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        legacyAudioFocusGranted = granted
      }
    }
  }

  private fun routeCommunicationOutputLocked(audioManager: AudioManager) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      runCatching {
        val devices = audioManager.availableCommunicationDevices
        // Prefer external headset / Bluetooth over speaker, and speaker over earpiece so remote
        // screen audio never collapses into the tiny phone earpiece when mic turns on.
        val preferredOrder = intArrayOf(
          AudioDeviceInfo.TYPE_BLE_HEADSET,
          AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
          AudioDeviceInfo.TYPE_WIRED_HEADSET,
          AudioDeviceInfo.TYPE_USB_HEADSET,
          AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
          AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
        )
        var chosen: AudioDeviceInfo? = null
        for (targetType in preferredOrder) {
          val match = devices.firstOrNull { it.type == targetType }
          if (match != null) {
            chosen = match
            break
          }
        }
        if (chosen != null) {
          audioManager.setCommunicationDevice(chosen)
          setCommunicationDevice = true
        }
      }
      return
    }

    runCatching {
      if (previousSpeakerphoneOn == null) {
        @Suppress("DEPRECATION")
        previousSpeakerphoneOn = audioManager.isSpeakerphoneOn
      }
      val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
      val hasBtSco = outputs.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
      val hasExternalHeadset = outputs.any { dev ->
        dev.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
          dev.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
          dev.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
          dev.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
          (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && dev.type == AudioDeviceInfo.TYPE_USB_HEADSET) ||
          (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && dev.type == AudioDeviceInfo.TYPE_HEARING_AID)
      }
      @Suppress("DEPRECATION")
      if (hasBtSco) {
        audioManager.startBluetoothSco()
        audioManager.isBluetoothScoOn = true
        audioManager.isSpeakerphoneOn = false
        startedBluetoothSco = true
      } else if (hasExternalHeadset) {
        audioManager.isSpeakerphoneOn = false
      } else {
        audioManager.isSpeakerphoneOn = true
      }
    }
  }

  private fun restoreCommunicationAudio() {
    synchronized(audioStateLock) {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      if (audioManager != null) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && setCommunicationDevice) {
          runCatching { audioManager.clearCommunicationDevice() }
        }
        setCommunicationDevice = false

        if (startedBluetoothSco) {
          @Suppress("DEPRECATION")
          runCatching {
            audioManager.isBluetoothScoOn = false
            audioManager.stopBluetoothSco()
          }
          startedBluetoothSco = false
        }
        previousSpeakerphoneOn?.let { prevSpeaker ->
          @Suppress("DEPRECATION")
          runCatching { audioManager.isSpeakerphoneOn = prevSpeaker }
          previousSpeakerphoneOn = null
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          (audioFocusRequest as? AudioFocusRequest)?.let { req ->
            runCatching { audioManager.abandonAudioFocusRequest(req) }
          }
          audioFocusRequest = null
        } else if (legacyAudioFocusGranted) {
          @Suppress("DEPRECATION")
          runCatching { audioManager.abandonAudioFocus(null) }
          legacyAudioFocusGranted = false
        }
        if (audioModeConfigured) {
          val prev = previousAudioMode
          previousAudioMode = null
          audioModeConfigured = false
          if (prev != null) {
            runCatching { audioManager.mode = prev }
          }
        }
      } else {
        setCommunicationDevice = false
        startedBluetoothSco = false
        previousSpeakerphoneOn = null
        audioFocusRequest = null
        legacyAudioFocusGranted = false
        previousAudioMode = null
        audioModeConfigured = false
      }
    }
  }

  private fun isCurrentSession(myGen: Long): Boolean =
    running.get() && generation.get() == myGen

  private fun captureLoop(myGen: Long) {
    // Clear any stale interrupt flag left by a previous stop().
    Thread.interrupted()
    if (!isCurrentSession(myGen)) {
      if (!running.get()) restoreCommunicationAudio()
      return
    }

    var record: AudioRecord? = null
    var aec: AcousticEchoCanceler? = null
    var ns: NoiseSuppressor? = null
    var agc: AutomaticGainControl? = null
    var opusEncoder: MediaCodec? = null
    var opusFailed = false
    var opusRecreations = 0
    var fatalCaptureError = false

    try {
      configureCommunicationAudio()
      if (!isCurrentSession(myGen)) return

      val minBuf = AudioRecord.getMinBufferSize(
        SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
      )
      if (minBuf <= 0) {
        fatalCaptureError = true
        return
      }
      val bufferSize = maxOf(minBuf, FRAME_BYTES * 4)
      val created = runCatching {
        AudioRecord(
          MediaRecorder.AudioSource.VOICE_COMMUNICATION,
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          bufferSize,
        )
      }.getOrNull()
      if (created == null || created.state != AudioRecord.STATE_INITIALIZED) {
        runCatching { created?.release() }
        fatalCaptureError = true
        return
      }
      record = created
      synchronized(recordLock) {
        if (!isCurrentSession(myGen)) return
        activeRecord = created
      }

      val sessionId = created.audioSessionId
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
      if (opusEncoder == null) {
        opusFailed = true
      } else {
        // Pre-warm MediaCodec Opus encoder with 2 silent 20 ms frames so first spoken word has zero lookahead stall.
        val silence = ByteArray(FRAME_BYTES)
        encodeOpusFrame(opusEncoder, silence, 0L)
        encodeOpusFrame(opusEncoder, silence, 20L)
      }

      val started = runCatching {
        created.startRecording()
        created.recordingState == AudioRecord.RECORDSTATE_RECORDING
      }.getOrDefault(false)
      if (!started) {
        fatalCaptureError = true
        return
      }

      val pcmBytes = ByteArray(FRAME_BYTES)
      val preRoll = ArrayDeque<ByteArray>(6)
      var wasSending = false
      var vadHangoverUntil = 0L
      var lastLevelAt = 0L
      var consecutiveEmptyOpus = 0
      var consecutiveReadErrors = 0
      var opusInputPtsMs = 40L
      // Preserve monotonic `seq` and `timestampMs` across capture restarts so the receiver never
      // drops a subsequent utterance as a late duplicate.
      if (seq > 0 || timestampMs > 0L) {
        timestampMs += 20L
      }

      while (isCurrentSession(myGen)) {
        var offset = 0
        var readResult = 0
        while (offset < FRAME_BYTES && isCurrentSession(myGen)) {
          val read = created.read(pcmBytes, offset, FRAME_BYTES - offset)
          if (read <= 0) {
            readResult = read
            break
          }
          offset += read
          consecutiveReadErrors = 0
        }
        if (!isCurrentSession(myGen)) break
        if (offset < FRAME_BYTES) {
          val isHardError = readResult == AudioRecord.ERROR_DEAD_OBJECT ||
            readResult == AudioRecord.ERROR_INVALID_OPERATION ||
            readResult == AudioRecord.ERROR_BAD_VALUE
          consecutiveReadErrors += 1
          if (isHardError || consecutiveReadErrors >= MAX_CONSECUTIVE_READ_ERRORS) {
            fatalCaptureError = true
            break
          }
          // Back off on transient zero/error reads so URGENT_AUDIO never busy-loops a CPU core.
          val sleepMs = minOf(50L, 10L * consecutiveReadErrors)
          try {
            Thread.sleep(sleepMs)
          } catch (_: InterruptedException) {
            break
          }
          continue
        }
        if (!transmitting.get()) continue

        val rms = computePcm16Rms(pcmBytes)
        val now = SystemClock.elapsedRealtime()
        val bypassVad = !handsfree
        val effectiveThreshold = if (isAiSpeaking()) 0.018 else VAD_THRESHOLD
        val shouldSend = if (bypassVad) {
          true
        } else {
          if (rms >= effectiveThreshold) vadHangoverUntil = now + VAD_HANGOVER_MS
          now <= vadHangoverUntil
        }

        if (now - lastLevelAt >= 60L) {
          lastLevelAt = now
          onLevel(if (shouldSend) min(1.0, rms * 8.0) else 0.0)
        }
        if (!shouldSend) {
          wasSending = false
          if (preRoll.size >= 6) preRoll.removeFirst()
          preRoll.addLast(pcmBytes.copyOf())
          continue
        }

        val pendingFrames = if (!wasSending && preRoll.isNotEmpty()) {
          val list = ArrayList<ByteArray>(preRoll.size + 1)
          while (preRoll.isNotEmpty()) list.add(preRoll.removeFirst())
          list.add(pcmBytes)
          list
        } else {
          listOf(pcmBytes)
        }
        wasSending = true

        for (framePcm in pendingFrames) {
          var sentOpus = false
          if (!opusFailed && opusEncoder != null) {
            val ptsMs = opusInputPtsMs
            opusInputPtsMs += 20L
            when (val encoded = encodeOpusFrame(opusEncoder, framePcm, ptsMs)) {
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
                  runCatching { opusEncoder?.stop() }
                  runCatching { opusEncoder?.release() }
                  opusEncoder = null
                  if (opusRecreations < MAX_OPUS_RECREATIONS) {
                    opusRecreations += 1
                    consecutiveEmptyOpus = 0
                    opusEncoder = createOpusEncoder()
                    if (opusEncoder == null) opusFailed = true
                  } else {
                    opusFailed = true
                  }
                } else {
                  sentOpus = true
                }
              }
              OpusEncodeResult.Failed -> {
                runCatching { opusEncoder?.stop() }
                runCatching { opusEncoder?.release() }
                opusEncoder = null
                if (opusRecreations < MAX_OPUS_RECREATIONS) {
                  opusRecreations += 1
                  consecutiveEmptyOpus = 0
                  opusEncoder = createOpusEncoder()
                  if (opusEncoder == null) opusFailed = true
                } else {
                  opusFailed = true
                }
              }
            }
          }
          if (!sentOpus) {
            emitPacket(ScreenAudioSpec.CODEC_PCM16_MONO, framePcm.copyOf())
          }
        }
      }
    } catch (_: Throwable) {
      if (isCurrentSession(myGen)) {
        fatalCaptureError = true
      }
    } finally {
      synchronized(recordLock) {
        if (activeRecord === record) {
          activeRecord = null
        }
        runCatching { record?.stop() }
      }
      runCatching { record?.release() }
      runCatching { aec?.release() }
      runCatching { ns?.release() }
      runCatching { agc?.release() }
      runCatching { opusEncoder?.stop() }
      runCatching { opusEncoder?.release() }

      val stillActiveForThisGen = generation.get() == myGen
      if (stillActiveForThisGen) {
        running.set(false)
        transmitting.set(false)
      }
      if (!running.get()) {
        restoreCommunicationAudio()
      }
      onLevel(0.0)
      if (fatalCaptureError && stillActiveForThisGen) {
        onCaptureError()
      }
    }
  }

  private fun createOpusEncoder(): MediaCodec? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    var codec: MediaCodec? = null
    return try {
      codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
      val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, SAMPLE_RATE, 1).apply {
        setInteger(MediaFormat.KEY_BIT_RATE, OPUS_BITRATE)
        setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, FRAME_BYTES * 2)
      }
      codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()
      codec
    } catch (_: Throwable) {
      runCatching { codec?.release() }
      null
    }
  }

  private fun encodeOpusFrame(codec: MediaCodec, pcmBytes: ByteArray, ptsMs: Long): OpusEncodeResult {
    return try {
      val inIdx = codec.dequeueInputBuffer(5_000L)
      if (inIdx >= 0) {
        val inBuf = codec.getInputBuffer(inIdx) ?: return OpusEncodeResult.Failed
        if (inBuf.capacity() < pcmBytes.size) return OpusEncodeResult.Failed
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
