package expo.modules.linkscreen

import android.content.Context
import android.content.res.Resources
import java.util.Locale

/**
 * The phone app's language for the screen's own failure messages, which the app shows as they
 * are: the preference `link-layout` stores (its `AppLanguage`), else the system language. English
 * for anything that is neither Chinese nor Japanese.
 */
internal object ScreenText {
  private const val PREFS = "linkshell.app_language"
  private const val KEY = "locale"

  fun text(context: Context, zh: String, en: String, ja: String): String {
    val stored = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
    // The system's first language, as `link-layout`'s `AppLanguage` reads it.
    val system = (Resources.getSystem().configuration.locales.get(0) ?: Locale.getDefault()).language.lowercase(Locale.ROOT)
    val language = when {
      stored == "zh" || stored == "en" || stored == "ja" -> stored
      system.startsWith("zh") -> "zh"
      system.startsWith("ja") -> "ja"
      else -> "en"
    }
    return when (language) {
      "zh" -> zh
      "ja" -> ja
      else -> en
    }
  }
}
