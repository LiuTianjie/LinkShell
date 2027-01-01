package expo.modules.linklayout

import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder.AudioSource
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.SystemClock
import java.io.Closeable

/** Keep audio policy scoped to this recording. Never force SCO, speakerphone or global call mode. */
internal class DictationMicrophone(
  private val audio: AudioManager,
  private val processing: String,
  interrupted: () -> Unit,
) : Closeable {
  private val listener = AudioManager.OnAudioFocusChangeListener { change ->
    if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) interrupted()
  }
  private var abandon: (() -> Unit)? = null
  private val playback = runCatching { audio.isMusicActive }.getOrDefault(false)

  @Suppress("DEPRECATION")
  fun requestFocus() {
    runCatching {
      val gain = AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE
      if (Build.VERSION.SDK_INT >= 26) {
        val request = AudioFocusRequest.Builder(gain)
          .setAudioAttributes(AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
          .setOnAudioFocusChangeListener(listener).build()
        if (audio.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
          abandon = { audio.abandonAudioFocusRequest(request) }
        }
      } else if (audio.requestAudioFocus(listener, AudioManager.STREAM_MUSIC, gain) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
        abandon = { audio.abandonAudioFocus(listener) }
      }
    }
  }

  override fun close() { runCatching { abandon?.invoke() } }

  private fun externalInput() = runCatching {
    audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull {
      when (it.type) {
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_BLE_HEADSET -> true
        else -> false
      }
    }
  }.getOrNull()

  private class Stream(val mic: AudioRecord) : Closeable {
    private val effects = mutableListOf<AudioEffect>()
    fun enable(create: (Int) -> AudioEffect?) {
      runCatching {
        val effect = create(mic.audioSessionId) ?: return
        effects.add(effect)
        if (!effect.enabled) effect.enabled = true
      }
    }
    override fun close() {
      effects.forEach { runCatching { it.release() } }
      runCatching { mic.release() }
    }
  }

  // Some drivers advertise a working format but fail on start or never supply frames.
  private fun open(source: Int, rate: Int, device: AudioDeviceInfo?): Stream? {
    val mono = AudioFormat.CHANNEL_IN_MONO
    val pcm = AudioFormat.ENCODING_PCM_16BIT
    val mic = runCatching {
      val min = AudioRecord.getMinBufferSize(rate, mono, pcm)
      if (min <= 0) return null
      AudioRecord(source, rate, mono, pcm, maxOf(min * 2, rate / 2))
    }.getOrNull() ?: return null
    val stream = Stream(mic)
    try {
      if (mic.state == AudioRecord.STATE_INITIALIZED) {
        if (device != null) runCatching { mic.setPreferredDevice(device) }
        if (source == AudioSource.VOICE_COMMUNICATION) {
          stream.enable { if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(it) else null }
          stream.enable { if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(it) else null }
          stream.enable { if (AutomaticGainControl.isAvailable()) AutomaticGainControl.create(it) else null }
        }
        mic.startRecording()
        if (mic.recordingState == AudioRecord.RECORDSTATE_RECORDING) return stream
      }
    } catch (_: Exception) { /* Continue with the next supported combination. */ }
    stream.close()
    return null
  }

  fun capture(running: () -> Boolean, accept: (ShortArray, Int, Int) -> Boolean): Boolean {
    val external = if (processing == "compat") null else externalInput()
    val enhanced = processing == "voice" || (processing == "auto" && playback && external == null)
    val sources = buildList {
      if (enhanced) add(AudioSource.VOICE_COMMUNICATION)
      if (processing == "compat") add(AudioSource.MIC)
      add(AudioSource.VOICE_RECOGNITION)
      if (processing != "compat") add(AudioSource.MIC)
    }
    for (rate in intArrayOf(16000, 48000, 44100)) for (source in sources) {
      if (!running()) return true
      val preferred = if (source == AudioSource.MIC) null else external
      val stream = open(source, rate, preferred) ?: continue
      stream.use {
        val mic = it.mic
        val block = ShortArray(rate / 25)
        var filled = 0
        var last = SystemClock.elapsedRealtime()
        var check = last + 500
        while (running()) {
          val count = try {
            mic.read(block, filled, block.size - filled, AudioRecord.READ_NON_BLOCKING)
          } catch (_: IllegalStateException) { break }
          if (count < 0) break
          val now = SystemClock.elapsedRealtime()
          if (now >= check && Build.VERSION.SDK_INT >= 29) {
            if (runCatching { mic.activeRecordingConfiguration?.isClientSilenced }.getOrNull() == true) return false
            check = now + 500
          }
          if (count == 0) {
            if (now - last >= 1000) break
            Thread.sleep(10)
            continue
          }
          last = now
          filled += count
          if (filled == block.size) {
            if (!accept(block, filled, rate)) return false
            filled = 0
          }
        }
        if (filled > 0 && !accept(block, filled, rate)) return false
        if (!running()) return true
      }
    }
    return false
  }
}
