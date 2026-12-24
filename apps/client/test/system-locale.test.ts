import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// "Follow the system" on a Chinese or Japanese phone: the app's language comes from the system's
// own list (`link-layout`'s `preferredLanguages`), not from Hermes' Intl, which reports the
// localization iOS picked among the ones the app declares.
vi.mock("expo-sqlite/kv-store", () => ({ default: { getItemSync: () => null, setItemSync: () => {} } }));

const globals = globalThis as { expo?: { modules?: Record<string, unknown> } };
const require = createRequire(import.meta.url);

beforeEach(() => vi.resetModules());
afterEach(() => {
  delete globals.expo;
  vi.restoreAllMocks();
});

function withSystemLanguages(languages: unknown) {
  globals.expo = { modules: { LinkLayout: { preferredLanguages: () => languages } } };
}

describe("the system language the app follows", () => {
  it("is the native list's first language, ahead of an English Intl", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ locale: "en-US" } as Intl.ResolvedDateTimeFormatOptions);
    for (const [languages, locale] of [[["zh-Hans-CN", "en"], "zh"], [["zh-Hant-TW"], "zh"], [["ja-JP", "en-US"], "ja"], [["fr-FR"], "en"]] as const) {
      vi.resetModules();
      withSystemLanguages(languages);
      const { detectDeviceSystemLocale, mobileLocaleStore } = await import("../src/lib/locale");
      expect(detectDeviceSystemLocale()).toBe(languages[0]);
      expect(mobileLocaleStore.getPreference()).toBe("system");
      expect(mobileLocaleStore.getLocale()).toBe(locale);
    }
  });

  it("falls back to Intl without the module (or with nothing in its list)", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ locale: "ja-JP" } as Intl.ResolvedDateTimeFormatOptions);
    withSystemLanguages([]);
    const { detectDeviceSystemLocale } = await import("../src/lib/locale");
    expect(detectDeviceSystemLocale()).toBe("ja-JP");
    delete globals.expo;
    expect(detectDeviceSystemLocale()).toBe("ja-JP");
  });

  it("follows a change of system language when asked to reread it", async () => {
    withSystemLanguages(["en-US"]);
    const { mobileLocaleStore, refreshMobileSystemLocale } = await import("../src/lib/locale");
    expect(mobileLocaleStore.getLocale()).toBe("en");
    withSystemLanguages(["zh-Hans-CN"]);
    expect(refreshMobileSystemLocale()).toBe("zh");
  });

  it("declares the languages it speaks to iOS, so iOS doesn't take the app for English-only", () => {
    const configure = require("../app.config.js") as (input: { config: Record<string, unknown> }) => { ios: { infoPlist?: Record<string, unknown> } };
    expect(configure({ config: { ios: {} } }).ios.infoPlist?.CFBundleLocalizations).toEqual(["en", "zh-Hans", "zh-Hant", "ja"]);
  });
});
