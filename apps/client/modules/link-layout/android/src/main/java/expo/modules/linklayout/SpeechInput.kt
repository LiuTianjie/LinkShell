package expo.modules.linklayout

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.annotation.Keep
import expo.modules.kotlin.Promise
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.log10
import kotlin.math.sqrt

@Keep
internal object DictationNative {
  init { System.loadLibrary("link_dictation") }
  fun directory(context: Context) = File(context.noBackupFilesDir, "dictation")
  external fun asset(root: String, cache: String, file: String, action: Int): Int
  external fun open(directory: String, language: String, hints: ByteArray): Long
  external fun push(handle: Long, pcm: FloatArray, size: Int, rate: Int): Int
  external fun text(handle: Long): ByteArray
  external fun finish(handle: Long): Int
  external fun close(handle: Long)
}

/** Main owns the promises. One serial capture thread owns AudioRecord and the JNI handle.
 * The Rust worker consumes a bounded queue independently of the microphone. */
internal class SpeechInput(private val context: Context, private val emit: (String, Map<String, Any>) -> Unit) {
  private class Recording(val id: String, var start: Promise?) {
    @Volatile var interrupted = false
    @Volatile var stopping = false
    @Volatile var cancelled = false
    var stop: Promise? = null
  }
  private val main = Handler(Looper.getMainLooper())
  private val capture = Executors.newSingleThreadExecutor()
  private var current: Recording? = null
  val active get() = current != null
  private val failure get() = AppLanguage.text(context, "无法完成本地听写，请检查麦克风和可用空间", "Offline dictation failed. Check the microphone and free space.", "オフライン音声入力に失敗しました。マイクと空き容量を確認してください")

  fun start(id: String, lang: String, hints: String, processing: String, promise: Promise) {
    cancel()
    val run = Recording(id, promise)
    current = run
    capture.execute {
      val result = try { record(run, lang, hints, processing) } catch (_: Exception) { null } catch (_: LinkageError) { null }
      main.post {
        if (current !== run) return@post
        current = null
        val starting = run.start
        val stopping = run.stop
        when {
          starting != null -> starting.resolve(mapOf("ok" to false, "reason" to failure))
          stopping != null && result != null -> stopping.resolve(mapOf("text" to result))
          stopping != null -> stopping.reject("ERR_DICTATION", failure, null)
          else -> emit("onSpeechError", mapOf("id" to id, "message" to failure))
        }
      }
    }
  }

  private fun record(run: Recording, lang: String, hints: String, processing: String): String? {
    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return null
    val dir = DictationNative.directory(context)
    if (run.cancelled) return null
    val handle = DictationNative.open(dir.path, lang, hints.toByteArray())
    if (handle == 0L) return null
    try {
      val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      DictationMicrophone(audio, processing) { run.interrupted = true }.use { input ->
        input.requestFocus()
        val pcm = FloatArray(1920)
        var frames = 0
        val ok = input.capture({ !run.cancelled && !run.stopping && !run.interrupted }) { samples, n, rate ->
          if (run.cancelled || run.interrupted) return@capture false
          if (frames == 0) main.post {
            if (current === run) {
              run.start?.resolve(mapOf("ok" to true))
              run.start = null
            }
          }
          var power = 0.0
          for (i in 0 until n) {
            val x = samples[i] / 32768f
            pcm[i] = x
            power += x * x
          }
          val state = DictationNative.push(handle, pcm, n, rate)
          if (state < 0) return@capture false
          val text = if (state > 0) DictationNative.text(handle).decodeToString() else null
          val meter = ++frames % 2 == 0
          if (text != null || meter) {
            val db = 20 * log10(sqrt(power / n).coerceAtLeast(0.00001))
            main.post {
              if (current !== run) return@post
              if (text != null) emit("onSpeechResult", mapOf("id" to run.id, "text" to text, "isFinal" to false))
              if (meter) emit("onSpeechLevel", mapOf("id" to run.id, "db" to db, "level" to ((db + 52) / 46).coerceIn(0.05, 1.0)))
            }
          }
          true
        }
        if (!ok || run.interrupted) return null
      }
      if (run.cancelled || DictationNative.finish(handle) < 0) return null
      return DictationNative.text(handle).decodeToString()
    } finally {
      DictationNative.close(handle)
    }
  }

  fun stop(id: String, promise: Promise) {
    val run = current
    if (run == null || run.id != id || run.stopping) {
      promise.reject("ERR_DICTATION", failure, null)
      return
    }
    run.stop = promise
    run.stopping = true
  }

  fun cancel(id: String? = null) {
    val run = current ?: return
    if (id != null && run.id != id) return
    current = null
    run.cancelled = true
    run.start?.resolve(mapOf("ok" to false))
    run.stop?.reject("ERR_CANCELLED", failure, null)
  }

  fun destroy() {
    cancel()
    capture.shutdown()
  }
}
