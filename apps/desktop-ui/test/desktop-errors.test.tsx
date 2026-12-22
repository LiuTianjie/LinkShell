import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_BRIDGE_ERROR_CODES,
  DesktopError,
  desktopErrorCode,
  desktopInvoke,
} from "../src/bridge/desktop-bridge";
import { copyImageToClipboard } from "../src/core/image-clipboard";
import {
  DESKTOP_DICTIONARIES,
  isDesktopI18nKey,
  setDesktopLocalePreference,
  translateDesktopError,
  type Locale,
} from "../src/core/i18n";

const here = dirname(fileURLToPath(import.meta.url));
const MAIN_DIR = resolve(here, "../../desktop/src/main");

/** The codes the main process may send, read from its own list so the two packages cannot drift. */
function mainErrorCodes(): string[] {
  const source = readFileSync(resolve(MAIN_DIR, "errors.ts"), "utf8");
  const list = /DESKTOP_ERROR_CODES = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? "";
  return [...list.matchAll(/"(\w+)"/g)].map((match) => match[1]!);
}

/** Every `desktopError("code", "text"` / `` `text` `` the main process throws, with `${…}` as `{}`. */
function mainCallSites(): Array<{ code: string; text: string }> {
  const sites: Array<{ code: string; text: string }> = [];
  for (const file of readdirSync(MAIN_DIR).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(resolve(MAIN_DIR, file), "utf8");
    for (const match of source.matchAll(/desktopError\(\s*"(\w+)",\s*(?:"([^"]*)"|`([^`]*)`)/g)) {
      sites.push({ code: match[1]!, text: (match[2] ?? match[3]!).replace(/\$\{[^}]*\}/g, "{}") });
    }
  }
  return sites;
}

const LOCALES: Locale[] = ["zh", "en", "ja"];
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("desktop shell error codes", () => {
  const originalDesktop = window.linkshellDesktop;

  beforeEach(() => {
    setDesktopLocalePreference("zh");
  });

  afterEach(() => {
    setDesktopLocalePreference("zh");
    if (originalDesktop) window.linkshellDesktop = originalDesktop;
    else delete window.linkshellDesktop;
  });

  it("words every main-process and bridge code in zh, en and ja", () => {
    const codes = [...new Set([...mainErrorCodes(), ...DESKTOP_BRIDGE_ERROR_CODES])];
    expect(codes.length).toBeGreaterThan(80);
    for (const code of codes) {
      const key = `desktop.error.${code}`;
      expect(isDesktopI18nKey(key), key).toBe(true);
      if (!isDesktopI18nKey(key)) continue;
      const zh = DESKTOP_DICTIONARIES.zh[key];
      for (const locale of LOCALES) {
        const text = DESKTOP_DICTIONARIES[locale][key];
        expect(text, `${locale} ${code}`).toBeTruthy();
        expect(placeholders(text), `${locale} ${code}`).toEqual(placeholders(zh));
        if (locale !== "zh") expect(text, `${locale} ${code}`).not.toBe(zh);
      }
    }
  });

  it("keeps the Chinese exactly as the main process words it", () => {
    const sites = mainCallSites();
    expect(sites.length).toBeGreaterThan(80);
    for (const { code, text } of sites) {
      const zh = DESKTOP_DICTIONARIES.zh[`desktop.error.${code}` as keyof (typeof DESKTOP_DICTIONARIES)["zh"]];
      expect(zh?.replace(/\{\w+\}/g, "{}"), code).toBe(text);
    }
  });

  it("falls back to the received text for a code this page does not know", () => {
    expect(translateDesktopError("en", "fromTheFuture")).toBeUndefined();
    setDesktopLocalePreference("en");
    const error = new DesktopError("来自新版本的错误", "fromTheFuture");
    expect(error.message).toBe("来自新版本的错误");
    expect(error.code).toBe("fromTheFuture");
    expect(new DesktopError("Host 说的话").message).toBe("Host 说的话");
  });

  it("translates a coded reply from the preload in the page's language", async () => {
    setDesktopLocalePreference("en");
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      invoke: vi.fn(),
      invokeReply: vi.fn(async () => ({
        ok: false as const,
        error: "无法修改开机启动：denied",
        code: "loginItemFailed",
        params: { detail: "denied" },
      })),
      postMessage: vi.fn(),
    };
    const failure = await desktopInvoke("setLoginItem", { enabled: true }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DesktopError);
    expect((failure as DesktopError).message).toBe("Couldn't change Open at Login: denied");
    expect((failure as DesktopError).fallback).toBe("无法修改开机启动：denied");
    expect(desktopErrorCode(failure)).toBe("loginItemFailed");

    setDesktopLocalePreference("ja");
    const ja = await desktopInvoke("setLoginItem").catch((error: unknown) => error);
    expect((ja as Error).message).toBe("ログイン時の起動を変更できませんでした：denied");
  });

  it("passes CLI text through and still works with a preload that has no invokeReply", async () => {
    setDesktopLocalePreference("en");
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      invoke: vi.fn(),
      invokeReply: vi.fn(async () => ({ ok: false as const, error: "网关拒绝了配对" })),
      postMessage: vi.fn(),
    };
    const cli = await desktopInvoke("action").catch((error: unknown) => error);
    expect((cli as Error).message).toBe("网关拒绝了配对");
    expect(desktopErrorCode(cli)).toBeUndefined();

    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      invoke: vi.fn(async () => {
        throw new Error("不支持的操作");
      }),
      postMessage: vi.fn(),
    };
    const old = await desktopInvoke("nope").catch((error: unknown) => error);
    expect((old as Error).message).toBe("不支持的操作");
  });

  it("recognises an unsupported copyImage by code in any language", async () => {
    setDesktopLocalePreference("en");
    const invokeReply = vi.fn(async () => ({ ok: false as const, error: "不支持的操作", code: "unsupported" }));
    window.linkshellDesktop = { shell: "electron", platform: "darwin", invoke: vi.fn(), invokeReply, postMessage: vi.fn() };
    const write = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    const originalItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    Object.defineProperty(navigator, "clipboard", { value: { write }, configurable: true, writable: true });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = class {
      constructor(readonly items: unknown) {}
    };
    try {
      await copyImageToClipboard("data:image/png;base64,iVBORw0KGgo=");
      expect(invokeReply).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true, writable: true });
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = originalItem;
    }
  });
});
