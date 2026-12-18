import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  decodeScreenAudioPacket,
  encodeScreenAudioPacket,
  SCREEN_AUDIO_CODEC_OPUS_MONO,
  SCREEN_AUDIO_CODEC_PCM16_MONO,
  SCREEN_MIC_PCM16_FRAME_BYTES,
} from "@linkshell/wire";
import { viewerPage } from "../src/screen-viewer.js";

function extractViewerScript(html: string): { script: string; iconsJson: string } {
  const iconsMatch = html.match(/<script type="application\/json" id="icons">([\s\S]*?)<\/script>/);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
  if (!iconsMatch || !scriptMatch) throw new Error("Failed to extract viewer inline script");
  return { iconsJson: iconsMatch[1]!, script: scriptMatch[1]! };
}

function mountViewerVm(options: { nativePicture?: boolean; inApp?: boolean } = {}) {
  const html = viewerPage("darwin", "zh");
  const { script, iconsJson } = extractViewerScript(html);

  const elements = new Map<string, Record<string, unknown>>();
  const makeClassList = (initial: string[] = []) => {
    const set = new Set(initial);
    return {
      add: (...names: string[]) => names.forEach((n) => set.add(n)),
      remove: (...names: string[]) => names.forEach((n) => set.delete(n)),
      toggle: (name: string, force?: boolean) => {
        if (force === undefined) {
          if (set.has(name)) { set.delete(name); return false; }
          set.add(name); return true;
        }
        if (force) set.add(name);
        else set.delete(name);
        return force;
      },
      contains: (name: string) => set.has(name),
    };
  };

  const makeEl = (id = "", initialClasses: string[] = []) => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const style = new Proxy<Record<string, string>>({}, {
      set: (t, p, v) => { t[String(p)] = String(v); return true; },
      get: (t, p) => (p === "setProperty" ? (k: string, v: string) => { t[k] = String(v); } : t[String(p)] ?? ""),
    });
    const el: Record<string, unknown> = {
      id,
      classList: makeClassList(initialClasses),
      style,
      dataset: {},
      children: [] as unknown[],
      textContent: "",
      innerHTML: "",
      value: "",
      scrollTop: 0,
      scrollHeight: 0,
      scrollLeft: 0,
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatchEvent: (ev: Record<string, unknown>) => {
        for (const fn of listeners.get(String(ev.type)) ?? []) fn(ev);
      },
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      append: (...c: unknown[]) => { (el.children as unknown[]).push(...c); },
      appendChild: (c: unknown) => { (el.children as unknown[]).push(c); return c; },
      insertAdjacentHTML: () => {},
      replaceChildren: (...c: unknown[]) => { el.children = c; },
      remove: () => {},
      focus: () => {},
      blur: () => {},
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
      setSelectionRange: () => {},
      scrollIntoView: () => {},
      play: () => Promise.resolve(),
      pause: () => {},
      animate: () => ({ cancel: () => {} }),
      getContext: () => ({ drawImage: () => {}, clearRect: () => {} }),
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 44, bottom: 44, width: 44, height: 44 }),
      offsetWidth: 44,
      offsetHeight: 44,
      listeners,
    };
    if (id) elements.set(id, el);
    return el;
  };

  const getEl = (id: string) => elements.get(id) ?? makeEl(id);
  for (const id of [
    "stage", "picture", "screen", "gpu", "video", "pointer", "note", "bar", "control-shell", "orb",
    "menu", "connection", "toast", "keys", "typing", "shortcut", "sheet", "actions", "maker",
    "makername", "composer", "words", "icons", "mode", "keyboard", "quick", "clipbar", "audiobar",
    "micbar", "micpanel", "michead", "micautoswitch", "micinstall",
    "fit", "info", "full", "widths", "match", "pacing", "langs", "makermods", "makerkey", "makersign",
    "compose", "sheetkeys", "sheetclose", "composeclose", "pasteclip", "sendreturn", "sendwords",
    "quickkey", "composekey", "hide", "makercancel", "makersave", "pastecomputer", "copycomputer",
    "privacycurtain", "lockdisconnect", "closeinfo", "connheadtext", "widthshead", "matchhead", "pacinghead",
    "cliphead", "privacyhead", "langhead", "status", "wordshint",
  ]) {
    const initialGone = ["menu", "connection", "micbar", "micpanel", "keys", "sheet", "composer", "maker", "widths", "match", "pacing"].includes(id);
    makeEl(id, initialGone ? ["gone"] : []);
  }
  getEl("icons").textContent = iconsJson;

  const wsSent: Array<Record<string, unknown>> = [];
  const appMessages: Array<Record<string, unknown>> = [];
  const nativeMessages: Array<Record<string, unknown>> = [];
  let activeWs: { onopen?: () => void; onmessage?: (ev: { data: string }) => void } | undefined;

  class FakeWS {
    readyState = 1;
    binaryType = "blob";
    constructor() {
      activeWs = this as unknown as { onopen?: () => void; onmessage?: (ev: { data: string }) => void };
    }
    send(data: string) {
      try { wsSent.push(JSON.parse(data) as Record<string, unknown>); } catch {}
    }
    close() { this.readyState = 3; }
  }

  let trackStopped = 0;
  class FakeAudioContext {
    sampleRate = 48000;
    state = "running";
    destination = {};
    resume = async () => {};
    close = () => {};
    createGain = () => ({ gain: { value: 1 }, connect: () => {}, disconnect: () => {} });
    createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} });
    createScriptProcessor = () => ({ onaudioprocess: null, connect: () => {}, disconnect: () => {} });
  }

  const storage = new Map<string, string>();
  const ctx: Record<string, unknown> = {
    window: undefined as unknown,
    document: {
      URL: "http://127.0.0.1:4321/",
      title: "",
      hidden: false,
      activeElement: null,
      fullscreenElement: null,
      fullscreenEnabled: false,
      documentElement: makeEl("html"),
      body: Object.assign(makeEl("body"), { dataset: { platform: "darwin" } }),
      getElementById: (id: string) => getEl(id),
      createElement: () => makeEl(),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    location: {
      protocol: "http:",
      host: "127.0.0.1:4321",
      pathname: "/",
      search: options.nativePicture ? "?token=t&video=1&transport=native" : "?token=t&video=1",
      replace: () => {},
    },
    navigator: {
      userAgent: "Mozilla/5.0",
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: () => { trackStopped += 1; } }],
        }),
      },
    },
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 2,
    matchMedia: () => ({ matches: true, addEventListener: () => {} }),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
    WebSocket: FakeWS,
    AudioContext: FakeAudioContext,
    URLSearchParams,
    performance: { now: () => 1000, timeOrigin: 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: (fn: () => void) => { void fn; return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    DataView, Uint8Array, Float32Array, Int16Array, ArrayBuffer, Map, Set, Math, JSON, Number, String, Boolean, Object, Array, Promise, Error, RegExp, encodeURIComponent, parseFloat, isFinite,
  };
  ctx.window = ctx;
  if (options.inApp) {
    ctx.ReactNativeWebView = {
      postMessage: (raw: string) => {
        try { appMessages.push(JSON.parse(raw) as Record<string, unknown>); } catch {}
      },
    };
  }
  if (options.nativePicture) {
    ctx.__linkshellChrome = { nativePicture: true };
    ctx.webkit = {
      messageHandlers: {
        linkshellScreen: {
          postMessage: (msg: Record<string, unknown>) => nativeMessages.push(msg),
        },
      },
    };
  }

  vm.runInNewContext(script, ctx);

  const tap = (id: string) => {
    const el = getEl(id) as { dispatchEvent: (ev: Record<string, unknown>) => void };
    el.dispatchEvent({ type: "pointerdown", pointerId: 1, button: 0, clientX: 10, clientY: 10, preventDefault: () => {}, stopPropagation: () => {} });
    el.dispatchEvent({ type: "pointerup", pointerId: 1, button: 0, clientX: 10, clientY: 10, preventDefault: () => {}, stopPropagation: () => {} });
  };

  const receiveMessage = (payload: Record<string, unknown>) => {
    if (options.nativePicture) {
      (ctx.linkshellNative as { message: (m: Record<string, unknown>) => void }).message(payload);
    } else {
      activeWs?.onmessage?.({ data: JSON.stringify(payload) });
    }
  };

  return { ctx, getEl, tap, receiveMessage, wsSent, appMessages, nativeMessages, getTrackStopped: () => trackStopped };
}

describe("screen remote microphone viewer integration", () => {
  it("keeps microphone controls strictly in the toolbar and connection panel without a floating dock or PTT UI", () => {
    const html = viewerPage("darwin", "zh");
    expect(html).toContain('id="micbar"');
    expect(html).toContain('id="micpanel"');
    expect(html).toContain('id="micautoswitch"');
    expect(html).toContain('id="micinstall"');
    expect(html).toContain("#micbar.on");
    expect(html).toContain("#orb.mic-live::after");
    expect(html).toContain('channel.label === "mic"');
    expect(html).toContain("AUDIO_CODEC_OPUS_MONO = 3");
    expect(html).toContain("AUDIO_CODEC_PCM16_MONO = 4");
    expect(html).toContain("window.linkshellMicState");

    expect(html).not.toContain('id="mic-dock"');
    expect(html).not.toContain('id="mic-ptt"');
    expect(html).not.toContain('id="mic-mode"');
    expect(html).not.toContain("按住说话");
    expect(html).not.toContain("Hold to Talk");
    expect(html).not.toContain("押して話す");
  });

  it("supports zh, en, and ja localization for menu-bar microphone controls", () => {
    const html = viewerPage("darwin", "en");
    expect(html).toContain("Remote Microphone");
    expect(html).toContain("Mute microphone");
    expect(html).toContain("リモートマイク");
    expect(html).toContain("マイクをオフ");
  });

  it("toggles browser microphone directly on/off from #micbar without a floating dock", async () => {
    const env = mountViewerVm();
    const micbar = env.getEl("micbar");
    const orb = env.getEl("orb");
    const micbarClasses = micbar.classList as { contains: (c: string) => boolean };
    const orbClasses = orb.classList as { contains: (c: string) => boolean };

    expect(micbarClasses.contains("gone")).toBe(true);

    env.receiveMessage({ mic: { supported: true, installed: true, active: false, autoSwitch: true } });
    expect(micbarClasses.contains("gone")).toBe(false);
    expect(micbarClasses.contains("on")).toBe(false);

    // First tap opens mic immediately (hands-free) and lights up #micbar + #orb dot.
    env.tap("micbar");
    await new Promise((r) => setImmediate(r));
    expect(micbarClasses.contains("on")).toBe(true);
    expect((micbar.getAttribute as (k: string) => string)("aria-pressed")).toBe("true");
    expect(orbClasses.contains("mic-live")).toBe(true);
    expect(env.wsSent).toContainEqual({ t: "mic", enabled: true, autoSwitch: true });

    // Second tap closes mic cleanly and stops media tracks.
    env.tap("micbar");
    await new Promise((r) => setImmediate(r));
    expect(micbarClasses.contains("on")).toBe(false);
    expect((micbar.getAttribute as (k: string) => string)("aria-pressed")).toBe("false");
    expect(orbClasses.contains("mic-live")).toBe(false);
    expect(env.getTrackStopped()).toBe(1);
    expect(env.wsSent).toContainEqual({ t: "mic", enabled: false, autoSwitch: true });
  });

  it("guides driver installation via panel in browser or native alert message in app when driver is not installed", async () => {
    const browserEnv = mountViewerVm();
    browserEnv.receiveMessage({ mic: { supported: true, installed: false, installing: false, active: false, autoSwitch: true } });
    browserEnv.tap("micbar");
    await Promise.resolve();
    expect((browserEnv.getEl("micbar").classList as { contains: (c: string) => boolean }).contains("on")).toBe(false);
    expect((browserEnv.getEl("connection").classList as { contains: (c: string) => boolean }).contains("gone")).toBe(false);

    const appEnv = mountViewerVm({ inApp: true });
    appEnv.receiveMessage({ mic: { supported: true, installed: false, installing: false, active: false, autoSwitch: true } });
    appEnv.tap("micbar");
    await Promise.resolve();
    expect(appEnv.appMessages).toContainEqual({ type: "micNeedInstall" });
  });

  it("delegates #micbar toggles to the native app and mirrors active state onto #micbar and #orb", () => {
    const nativeEnv = mountViewerVm({ nativePicture: true, inApp: true });
    nativeEnv.receiveMessage({ mic: { supported: true, installed: true, active: false, autoSwitch: true } });
    nativeEnv.tap("micbar");
    expect(nativeEnv.appMessages).toContainEqual({ type: "micToggle" });

    (nativeEnv.ctx.linkshellMicState as (s: Record<string, unknown>) => void)({ active: true, autoSwitch: true, notify: true });
    expect((nativeEnv.getEl("micbar").classList as { contains: (c: string) => boolean }).contains("on")).toBe(true);
    expect((nativeEnv.getEl("orb").classList as { contains: (c: string) => boolean }).contains("mic-live")).toBe(true);
    expect(nativeEnv.getEl("toast").textContent).toBe("麦克风已开启");

    (nativeEnv.ctx.linkshellMicState as (s: Record<string, unknown>) => void)({ active: false, autoSwitch: true, notify: true });
    expect((nativeEnv.getEl("micbar").classList as { contains: (c: string) => boolean }).contains("on")).toBe(false);
    expect((nativeEnv.getEl("orb").classList as { contains: (c: string) => boolean }).contains("mic-live")).toBe(false);
    expect(nativeEnv.getEl("toast").textContent).toBe("麦克风已关闭");
  });

  it("encodes and decodes mono mic voice packets compatibly with the wire contract", () => {
    const pcm = new Uint8Array(SCREEN_MIC_PCM16_FRAME_BYTES);
    const encoded = encodeScreenAudioPacket({
      codec: SCREEN_AUDIO_CODEC_PCM16_MONO,
      seq: 42,
      timestampMs: 840,
      payload: pcm,
    });
    const decoded = decodeScreenAudioPacket(encoded);
    expect(decoded?.codec).toBe(SCREEN_AUDIO_CODEC_PCM16_MONO);
    expect(decoded?.seq).toBe(42);
    expect(decoded?.timestampMs).toBe(840);
    expect(decoded?.payload.byteLength).toBe(1920);

    const opusEncoded = encodeScreenAudioPacket({
      codec: SCREEN_AUDIO_CODEC_OPUS_MONO,
      seq: 43,
      timestampMs: 860,
      payload: new Uint8Array([0x01, 0x02, 0x03]),
    });
    const opusDecoded = decodeScreenAudioPacket(opusEncoded);
    expect(opusDecoded?.codec).toBe(SCREEN_AUDIO_CODEC_OPUS_MONO);
    expect(opusDecoded?.seq).toBe(43);
  });
});
