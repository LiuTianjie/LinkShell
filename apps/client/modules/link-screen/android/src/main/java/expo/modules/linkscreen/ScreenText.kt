package expo.modules.linkscreen

import android.content.Context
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
    val language = when {
      stored == "zh" || stored == "en" || stored == "ja" -> stored
      Locale.getDefault().language.lowercase(Locale.ROOT).startsWith("zh") -> "zh"
      Locale.getDefault().language.lowercase(Locale.ROOT).startsWith("ja") -> "ja"
      else -> "en"
    }
    return when (language) {
      "zh" -> zh
      "ja" -> ja
      else -> en
    }
  }
}
