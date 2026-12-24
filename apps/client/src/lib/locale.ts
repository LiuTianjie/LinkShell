import {
  createLocaleStore,
  dateLocaleTag,
  detectLocale,
  LOCALE_LABELS,
  resolveLocalePreference,
  t as translateKey,
  type I18nKey,
  type I18nVars,
  type Locale,
  type LocalePreference,
  type LocaleStorage,
} from "@linkshell/client-core";
import Storage from "expo-sqlite/kv-store";
import { actionErrorText } from "./action-error";
import { pickLocaleText, registerLocaleSource, type LocalizedTriplet } from "./locale-text";
import { useCallback, useSyncExternalStore } from "react";

export {
  dateLocaleTag,
  detectLocale,
  LOCALE_LABELS,
  resolveLocalePreference,
  translateKey,
  type I18nKey,
  type I18nVars,
  type Locale,
  type LocalePreference,
};

export { pickLocaleText, type LocalizedTriplet };

type LanguageModule = { preferredLanguages?: () => unknown };

/**
 * The system's first language from `link-layout` (iOS `Locale.preferredLanguages`, Android's
 * system `LocaleList`). Read off `globalThis.expo.modules` rather than through the module's JS so
 * this file stays free of React Native for the tests; expo-sqlite above has installed them by now.
 */
function nativePreferredLanguage(): string | undefined {
  try {
    const native = (globalThis as { expo?: { modules?: Record<string, LanguageModule | undefined> } }).expo?.modules?.LinkLayout;
    const languages = native?.preferredLanguages?.();
    if (!Array.isArray(languages)) return undefined;
    const first = languages.find((value): value is string => typeof value === "string" && value.trim().length > 0);
    return first;
  } catch {
    return undefined;
  }
}

/**
 * The language "follow the system" follows. The native list first: Hermes' Intl reports the
 * locale iOS resolved against the app's declared localizations, which was English on Chinese
 * phones while the app declared none. Intl stays the fallback for builds without the module.
 */
export function detectDeviceSystemLocale(): string | undefined {
  const native = nativePreferredLanguage();
  if (native) return native;
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return undefined;
  }
}

const kvStorage: LocaleStorage = {
  getItem(key: string): string | null {
    try {
      return Storage.getItemSync(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      Storage.setItemSync(key, value);
    } catch {
      // Ignore storage write errors in restricted test sandboxes.
    }
  },
};

export const mobileLocaleStore = createLocaleStore({
  storage: kvStorage,
  systemLocale: detectDeviceSystemLocale(),
});

registerLocaleSource(() => mobileLocaleStore.getLocale());

export function getMobileLocale(): Locale {
  return mobileLocaleStore.getLocale();
}

export function getMobileLocalePreference(): LocalePreference {
  return mobileLocaleStore.getPreference();
}

export function setMobileLocalePreference(preference: LocalePreference): Locale {
  return mobileLocaleStore.setPreference(preference, detectDeviceSystemLocale());
}

/** Rereads the system language (the app comes back after the user changed it in Settings). */
export function refreshMobileSystemLocale(): Locale {
  return mobileLocaleStore.setSystemLocale(detectDeviceSystemLocale());
}

export function mt(key: I18nKey, vars?: I18nVars): string {
  return mobileLocaleStore.t(key, vars);
}

export const MOBILE_LOCALE_OPTIONS: ReadonlyArray<{
  value: LocalePreference;
  label: (locale: Locale) => string;
}> = [
  { value: "system", label: (locale) => translateKey(locale, "locale.system") },
  { value: "zh", label: () => LOCALE_LABELS.zh },
  { value: "en", label: () => LOCALE_LABELS.en },
  { value: "ja", label: () => LOCALE_LABELS.ja },
];

function subscribeSnapshot(onStoreChange: () => void): () => void {
  return mobileLocaleStore.subscribe(() => onStoreChange());
}

function getSnapshot(): string {
  return `${mobileLocaleStore.getPreference()}:${mobileLocaleStore.getLocale()}`;
}

export function useLocale() {
  useSyncExternalStore(subscribeSnapshot, getSnapshot, getSnapshot);
  const locale = mobileLocaleStore.getLocale();
  const preference = mobileLocaleStore.getPreference();

  const t = useCallback(
    (key: I18nKey, vars?: I18nVars) => translateKey(locale, key, vars),
    [locale],
  );

  const pick = useCallback(
    (copy: LocalizedTriplet) => pickLocaleText(locale, copy),
    [locale],
  );

  const setPreference = useCallback((next: LocalePreference) => {
    setMobileLocalePreference(next);
  }, []);

  return {
    locale,
    preference,
    setPreference,
    t,
    pick,
    speechLocale: dateLocaleTag(locale),
  };
}

/** A failed action in the app's language, without the RPC layer's method names (see `actionErrorText`). */
export function describeActionError(error: unknown): string {
  return actionErrorText(error, getMobileLocale());
}
