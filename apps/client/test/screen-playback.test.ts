import { describe, expect, it } from "vitest";
import { buildScreenViewerQuery, formatScreenConnectionPath, initialScreenPlayback, mobileScreenMatch, resolveScreenPlaybackFailure, screenAppLoadingGuardScript, screenNativePointerBridgeScript, screenPlayback } from "../src/lib/screen-playback";

describe("automatic screen playback", () => {
  it("starts with the native receiver where available, otherwise the standard receiver", () => {
    expect(initialScreenPlayback(true).mode).toBe("native");
    expect(initialScreenPlayback(false).mode).toBe("standard");
  });

  it("tries standard video before the relay and does not loop after the last route", () => {
    let state = initialScreenPlayback(true);
    state = screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 });
    expect(state.mode).toBe("standard");
    expect(screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 })).toBe(state);
    state = screenPlayback(state, { type: "unavailable", mode: "standard", generation: 0 });
    expect(state.mode).toBe("relay");
    expect(screenPlayback(state, { type: "unavailable", mode: "relay", generation: 0 })).toBe(state);
  });

  it("retries the native path on a new attempt while ignoring callbacks from the old attempt", () => {
    let state = initialScreenPlayback(true);
    state = screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 });
    state = screenPlayback(state, { type: "restart", nativeAvailable: true });
    expect(state).toEqual({ mode: "native", generation: 1 });
    expect(screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 })).toBe(state);
    expect(screenPlayback(state, { type: "unavailable", mode: "standard", generation: 0 })).toBe(state);
  });

  it("reuses the same playback mode after a live drop instead of downgrading native to WebView", () => {
    const base = { takenMessage: "taken", idleMessage: "idle" };
    // Startup failure still falls back native -> standard -> relay -> failure.
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", wasLive: false, canAutoReconnect: true })).toEqual({
      nextPlayback: "standard",
    });
    // Mid-session drop after live video reconnects on the same path (e.g. after background suspension).
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", wasLive: true, canAutoReconnect: true })).toEqual({
      nextPlayback: "native",
    });
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "relay", wasLive: true, canAutoReconnect: true })).toEqual({
      nextPlayback: "relay",
    });
    // Explicit remote termination never auto-reconnects or falls back.
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", description: "taken", wasLive: true, canAutoReconnect: true })).toEqual({
      failure: "taken",
    });
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", description: "idle", wasLive: true, canAutoReconnect: true })).toEqual({
      failure: "idle",
    });
    // Exhausted auto-reconnect budget falls back safely instead of looping forever.
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", wasLive: true, canAutoReconnect: false })).toEqual({
      nextPlayback: "standard",
    });
  });

  it("matches tablet/iPad aspect ratio without reshaping narrow phone displays", () => {
    // iPad Pro 13" landscape
    expect(mobileScreenMatch({ width: 1366, height: 1024, scale: 2 }, { width: 1366, height: 1024, scale: 2 })).toBe("1366x1024@2");
    // iPad Pro 11" started in portrait before entering fullscreen landscape
    expect(mobileScreenMatch({ width: 834, height: 1194, scale: 2 }, { width: 834, height: 1194, scale: 2 })).toBe("1194x834@2");
    // iPad Stage Manager custom landscape window
    expect(mobileScreenMatch({ width: 1000, height: 750, scale: 2 }, { width: 1366, height: 1024, scale: 2 })).toBe("1000x750@2");
    // iPhone Pro Max (portrait or landscape) never triggers desktop resolution matching
    expect(mobileScreenMatch({ width: 440, height: 956, scale: 3 }, { width: 440, height: 956, scale: 3 })).toBeUndefined();
    expect(mobileScreenMatch({ width: 956, height: 440, scale: 3 }, { width: 956, height: 440, scale: 3 })).toBeUndefined();
  });

  it("includes match and transport=native query parameters when native playback is active", () => {
    const query = buildScreenViewerQuery({
      token: "tok",
      playback: "native",
      display: 0,
      width: "1920",
      mode: "trackpad",
      via: "direct",
      isDirectComputer: false,
      pacing: "immediate",
      audio: false,
      match: "1366x1024@2",
    });
    expect(query.get("match")).toBe("1366x1024@2");
    expect(query.get("transport")).toBe("native");
    expect(query.get("nativeLoading")).toBe("1");
    expect(query.get("turn")).toBe("1");

    const standardQuery = buildScreenViewerQuery({
      token: "tok",
      playback: "standard",
      display: 0,
      width: "1920",
      mode: "trackpad",
      via: "relay",
      isDirectComputer: false,
      pacing: "immediate",
      audio: true,
    });
    expect(standardQuery.get("transport")).toBeNull();
    expect(standardQuery.get("nativeLoading")).toBe("1");
    expect(standardQuery.get("audio")).toBe("1");
  });

  it("injects an idempotent monotonic mobile WebView CSS guard suppressing duplicate adjusting/loading splashes", () => {
    type FakeStyle = {
      id: string;
      textContent: string;
      attrs: Record<string, string>;
      getAttribute(name: string): string | null;
      setAttribute(name: string, value: string): void;
    };
    const styles = new Map<string, FakeStyle>();
    const fakeDocument = {
      head: { appendChild: (el: FakeStyle) => { styles.set(el.id, el); } },
      documentElement: { appendChild: (el: FakeStyle) => { styles.set(el.id, el); } },
      createElement: (): FakeStyle => {
        const attrs: Record<string, string> = {};
        return {
          id: "",
          textContent: "",
          attrs,
          getAttribute: (name: string) => attrs[name] ?? null,
          setAttribute: (name: string, value: string) => { attrs[name] = value; },
        };
      },
      getElementById: (id: string) => styles.get(id) ?? null,
    };

    new Function("document", screenAppLoadingGuardScript(false))(fakeDocument);
    expect(styles.size).toBe(1);
    expect(styles.get("__ls_app_loading_guard")?.textContent).toBe(
      '#note[data-state="adjusting"],#note[data-state="paused"]{display:none!important;}',
    );

    // Calling with strict=true upgrades the same style node in place without duplicating tags.
    new Function("document", screenAppLoadingGuardScript(true))(fakeDocument);
    expect(styles.size).toBe(1);
    expect(styles.get("__ls_app_loading_guard")?.textContent).toBe(
      '#note:not([data-state="error"]):not([data-state="blocked"]){display:none!important;}',
    );

    // Subsequent onLoadEnd calling strict=false in standard/relay mode never downgrades the strict guard.
    new Function("document", screenAppLoadingGuardScript(false))(fakeDocument);
    expect(styles.size).toBe(1);
    expect(styles.get("__ls_app_loading_guard")?.textContent).toBe(
      '#note:not([data-state="error"]):not([data-state="blocked"]){display:none!important;}',
    );
  });

  it("formats native LAN, direct WAN, TURN relay, WebRTC videoPath, and gateway fallback path labels accurately", () => {
    expect(formatScreenConnectionPath({ playback: "native", nativePath: "lan", streamVia: "relay", isDirectComputer: false })).toBe("局域网直连");
    expect(formatScreenConnectionPath({ playback: "native", nativePath: "direct", streamVia: "relay", isDirectComputer: false })).toBe("直连");
    expect(formatScreenConnectionPath({ playback: "native", nativePath: "relay", streamVia: "direct", isDirectComputer: false })).toBe("经中转服务器");
    expect(formatScreenConnectionPath({ playback: "native", nativePath: null, streamVia: "relay", isDirectComputer: false })).toBe("经网关中转");
    expect(formatScreenConnectionPath({ playback: "standard", nativePath: "lan", videoPath: null, streamVia: "relay", isDirectComputer: false })).toBe("经网关中转");
    expect(formatScreenConnectionPath({ playback: "standard", nativePath: null, videoPath: "lan", streamVia: "relay", isDirectComputer: false })).toBe("局域网直连");
    expect(formatScreenConnectionPath({ playback: "standard", nativePath: null, videoPath: "direct", streamVia: "relay", isDirectComputer: false })).toBe("直连");
    expect(formatScreenConnectionPath({ playback: "standard", nativePath: null, videoPath: "relay", streamVia: "direct", isDirectComputer: false })).toBe("经中转服务器");
    expect(formatScreenConnectionPath({ playback: "standard", nativePath: null, streamVia: "direct", isDirectComputer: false })).toBe("直连");
    expect(formatScreenConnectionPath({ playback: "relay", nativePath: null, videoPath: "lan", streamVia: "relay", isDirectComputer: true })).toBe("直连");
    expect(formatScreenConnectionPath({ playback: "relay", nativePath: null, videoPath: "lan", streamVia: "relay", isDirectComputer: false })).toBe("经网关中转");
  });

  it("generates an executable iOS native pointer bridge that blocks stray typing focus on older hosts", () => {
    const script = screenNativePointerBridgeScript();
    const posted: unknown[] = [];
    const listeners = new Map<string, { fn: (ev: unknown) => void; capture: boolean }[]>();
    const makeEl = (id: string, classes: string[] = []) => {
      const set = new Set(classes);
      let focused = 0;
      let blurred = 0;
      return {
        id,
        tagName: id === "typing" || id === "shortcut" ? "TEXTAREA" : "DIV",
        classList: { contains: (c: string) => set.has(c), add: (c: string) => set.add(c), remove: (c: string) => set.delete(c) },
        addEventListener: (type: string, fn: (ev: unknown) => void, opts?: boolean | { capture?: boolean }) => {
          const key = `${id}:${type}`;
          const list = listeners.get(key) ?? [];
          list.push({ fn, capture: opts === true || (typeof opts === "object" && opts?.capture === true) });
          listeners.set(key, list);
        },
        focus: () => { focused += 1; },
        blur: () => { blurred += 1; },
        get focused() { return focused; },
        get blurred() { return blurred; },
      };
    };
    const elements: Record<string, ReturnType<typeof makeEl>> = {
      mode: makeEl("mode", ["on"]),
      menu: makeEl("menu", ["gone"]),
      connection: makeEl("connection", ["gone"]),
      sheet: makeEl("sheet", ["gone"]),
      composer: makeEl("composer", ["gone"]),
      keyboard: makeEl("keyboard"),
      sheetkeys: makeEl("sheetkeys"),
      keys: makeEl("keys"),
      typing: makeEl("typing"),
      shortcut: makeEl("shortcut"),
      stage: makeEl("stage"),
    };
    const styles: { textContent: string }[] = [];
    const fakeDocument = {
      activeElement: null,
      body: {},
      documentElement: { appendChild: (node: { textContent: string }) => styles.push(node) },
      head: { appendChild: (node: { textContent: string }) => styles.push(node) },
      createElement: () => ({ textContent: "" }),
      getElementById: (id: string) => elements[id] ?? null,
      addEventListener: () => {},
    };
    const fakeWindow: {
      webkit: { messageHandlers: { linkshellScreen: { postMessage: (msg: unknown) => void } } };
      __linkshellNativePointerState?: unknown;
    } = {
      webkit: { messageHandlers: { linkshellScreen: { postMessage: (msg: unknown) => posted.push(msg) } } },
    };

    const run = new Function("window", "document", "getComputedStyle", script);
    run(fakeWindow, fakeDocument, () => ({ display: "block" }));

    expect(styles[0]?.textContent).toContain("pointer-events:none");
    expect(posted[0]).toEqual({ kind: "hardwareKeys", controlling: true, webInputFocused: false, panelOpen: false, focus: false });

    // Stray typing.focus() from an older host's mouseDown is blocked and redirects focus to native hardwareKeys.
    elements.typing.focus();
    expect(elements.typing.focused).toBe(0);
    expect(posted.at(-1)).toEqual({ kind: "hardwareKeys", controlling: true, webInputFocused: false, panelOpen: false, focus: true });

    // Explicit tap on #keyboard unlocks typing.focus().
    for (const h of listeners.get("keyboard:pointerdown") ?? []) h.fn({});
    elements.typing.focus();
    expect(elements.typing.focused).toBe(1);

    // Mouse pointerdown on #stage re-locks typing.focus() and suppresses duplicate right-click (button 2).
    let prevented = false;
    let stopped = false;
    for (const h of listeners.get("stage:pointerdown") ?? []) {
      h.fn({ pointerType: "mouse", button: 2, preventDefault: () => { prevented = true; }, stopImmediatePropagation: () => { stopped = true; } });
    }
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    elements.typing.focus();
    expect(elements.typing.focused).toBe(1);

    // Non-ctrl wheel on #stage is suppressed so native indirectScrollRecognizer owns scrolling.
    let wheelPrevented = false;
    let wheelStopped = false;
    for (const h of listeners.get("stage:wheel") ?? []) {
      h.fn({ ctrlKey: false, preventDefault: () => { wheelPrevented = true; }, stopImmediatePropagation: () => { wheelStopped = true; } });
    }
    expect(wheelPrevented).toBe(true);
    expect(wheelStopped).toBe(true);
  });
});
