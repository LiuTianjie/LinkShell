import type { Locale } from "@linkshell/client-core";

// Kept apart from `locale.ts` so pure modules (and their tests) can translate without loading
// the locale store, which pulls in expo-sqlite.
export type { Locale };

export interface LocalizedTriplet {
  zh: string;
  en: string;
  ja: string;
}

export function pickLocaleText(locale: Locale, copy: LocalizedTriplet): string {
  return copy[locale] ?? copy.en;
}

// `locale.ts` registers the real store when it loads (the app always loads it first); until then,
// and in tests that never load it, text comes out in the source language.
let readLocale: () => Locale = () => "zh";

export function registerLocaleSource(read: () => Locale): void {
  readLocale = read;
}

/** The app's current language, for pure modules whose callers don't pass one. Read at call time, never at module load. */
export function currentLocale(): Locale {
  return readLocale();
}

/** `pickLocaleText` in the app's current language. */
export function localText(copy: LocalizedTriplet): string {
  return pickLocaleText(readLocale(), copy);
}
