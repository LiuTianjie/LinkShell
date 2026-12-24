package expo.modules.linklayout

import android.content.Context
import android.content.res.Resources
import java.util.Locale

/**
 * The language the phone app is set to, for the words this module writes without JavaScript
 * (speech errors, the background-action notification). The app stores its choice through
 * `setAppLanguage`; with none stored it is the system language. English for anything that is
 * neither Chinese nor Japanese, as in the app. `link-screen` reads the same preference.
 */
internal object AppLanguage {
  const val PREFS = "linkshell.app_language"
  const val KEY = "locale"

  fun store(context: Context, locale: String?) {
    val editor = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
    if (locale == "zh" || locale == "en" || locale == "ja") editor.putString(KEY, locale) else editor.remove(KEY)
    editor.apply()
  }

  fun current(context: Context): String {
    val stored = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
    if (stored == "zh" || stored == "en" || stored == "ja") return stored
    // The system's first language, as the app's JavaScript reads it (`preferredLanguages`).
    val system = (Resources.getSystem().configuration.locales.get(0) ?: Locale.getDefault()).language.lowercase(Locale.ROOT)
    return when {
      system.startsWith("zh") -> "zh"
      system.startsWith("ja") -> "ja"
      else -> "en"
    }
  }

  fun text(context: Context, zh: String, en: String, ja: String): String = when (current(context)) {
    "zh" -> zh
    "ja" -> ja
    else -> en
  }
}
