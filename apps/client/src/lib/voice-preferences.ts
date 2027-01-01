import * as SecureStore from "expo-secure-store";
import { languages } from "./dictation-packs";
import { useAccount } from "./account";
import { defaultDictation, learnCorrections, VOICE_LANGUAGES, type DictationPreferences } from "./voice-lexicon";

export function dictationKey() {
  return "linkshell.dictation.v1." + (useAccount.getState().session?.userId ?? "local");
}

export function readDictation(key = dictationKey()): DictationPreferences {
  try {
    const raw = SecureStore.getItem(key);
    if (raw) {
      const pref = JSON.parse(raw);
      if (VOICE_LANGUAGES.includes(pref.language) && typeof pref.vocabulary === "string"
        && (pref.selected === undefined || Array.isArray(pref.selected)
          && pref.selected.every((lang: unknown) => languages.some((key) => key === lang)))
        && typeof pref.learn === "boolean" && Array.isArray(pref.learned)
        && pref.learned.every((word: unknown) => typeof word === "string")) {
        if (!["auto", "voice", "compat"].includes(pref.processing)) delete pref.processing;
        return pref;
      }
    }
  } catch { /* A locked keychain must not prevent offline transcription. */ }
  return defaultDictation;
}

export function saveDictation(key: string, pref: DictationPreferences) {
  SecureStore.setItem(key, JSON.stringify(pref), { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
}

export function rememberEdit(key: string, before: string, after: string) {
  if (key !== dictationKey() || before === after) return;
  const current = readDictation(key);
  const updated = learnCorrections(current, before, after);
  if (current !== updated) saveDictation(key, updated);
}
