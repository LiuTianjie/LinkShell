// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { SessionSummary } from "@linkshell/wire";
import {
  DESKTOP_SHORTCUT_META,
  DESKTOP_SHORTCUTS,
  GO_TO_LINE_EVENT,
  QUOTE_SELECTION_EVENT,
  REOPEN_TAB_EVENT,
  dispatchDesktopCommand,
  formatShortcut,
  requestGoToLine,
  requestQuoteSelection,
  requestReopenTab,
  setDesktopTaskbarProgress,
  setDesktopWindowMeta,
  updateDesktopMenuBarAttention,
  type DesktopMessage,
} from "../src/bridge";
import {
  COMPOSER_SEND_KEY_STORAGE_KEY,
  SOUND_CUE_STORAGE_KEY,
  clearUnsavedWorkForTests,
  composerSendKeyStore,
  getBaseWindowTitle,
  playGentleAttentionChime,
  registerUnsavedWork,
  resetBaseWindowTitleForTests,
  resetComposerSendKeyForTests,
  resetSoundCueForTests,
  setBaseWindowTitle,
  setComposerSendKey,
  setSoundCueEnabled,
  soundCueStore,
  startSessionAttention,
  type Connection,
} from "../src/core";

function session(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agent: "codex",
    cwd: "/Users/me/code/linkshell",
    title: `Session ${id}`,
    state: "idle",
    createdAt: 1,
    updatedAt: 100,
    ...patch,
  } as SessionSummary;
}

function byId(...list: SessionSummary[]): Record<string, SessionSummary> {
  return Object.fromEntries(list.map((entry) => [entry.id, entry]));
}

describe("dynamic window title coordination", () => {
  beforeEach(() => {
    resetBaseWindowTitleForTests();
  });

  afterEach(() => {
    resetBaseWindowTitleForTests();
  });

  it("composes unread count prefix with dynamic base title instead of resetting to LinkShell", () => {
    const store = createStore(() => ({
      status: "online" as string,
      sessions: byId(session("s1", { state: "running" })),
    }));
    const connection = { computer: { key: "wss://gw#m1" }, store } as unknown as Connection;
    const fakeDoc = {
      title: "LinkShell",
      visibilityState: "visible" as DocumentVisibilityState,
      hasFocus: () => true,
    };

    setBaseWindowTitle("Refactor Auth — linkshell — LinkShell");
    expect(getBaseWindowTitle()).toBe("Refactor Auth — linkshell — LinkShell");

    const stop = startSessionAttention({
      subscribeConnections: (listener) => {
        listener([connection]);
        return () => {};
      },
      browser: { document: fakeDoc },
    });

    expect(fakeDoc.title).toBe("Refactor Auth — linkshell — LinkShell");

    store.setState({ sessions: byId(session("s1", { state: "waiting" })) });
    expect(fakeDoc.title).toBe("(1) Refactor Auth — linkshell — LinkShell");

    // Switching sessions while unread count > 0 keeps the (1) prefix on the new base title.
    setBaseWindowTitle("Fix Tests — api — LinkShell");
    expect(fakeDoc.title).toBe("(1) Fix Tests — api — LinkShell");

    // Clearing unread count restores the current dynamic base title (not hardcoded "LinkShell").
    store.setState({ sessions: byId(session("s1", { state: "idle" })) });
    expect(fakeDoc.title).toBe("Fix Tests — api — LinkShell");

    // Passing a string that already starts with "(3) " strips the old badge prefix cleanly.
    setBaseWindowTitle("(3) Clean Title — LinkShell");
    expect(getBaseWindowTitle()).toBe("Clean Title — LinkShell");
    expect(fakeDoc.title).toBe("Clean Title — LinkShell");

    stop();
  });
});

describe("desktop sound cue preference & gentle chime", () => {
  const originalAudioContext = (window as Window & { AudioContext?: unknown }).AudioContext;

  beforeEach(() => {
    localStorage.removeItem(SOUND_CUE_STORAGE_KEY);
    resetSoundCueForTests();
  });

  afterEach(() => {
    localStorage.removeItem(SOUND_CUE_STORAGE_KEY);
    (window as Window & { AudioContext?: unknown }).AudioContext = originalAudioContext;
    resetSoundCueForTests();
  });

  it("defaults to false, persists under linkshell.desktop.soundCue, and safely no-ops without AudioContext", () => {
    expect(soundCueStore.getState().enabled).toBe(false);
    expect(() => playGentleAttentionChime("waiting")).not.toThrow();

    setSoundCueEnabled(true);
    expect(soundCueStore.getState().enabled).toBe(true);
    expect(localStorage.getItem(SOUND_CUE_STORAGE_KEY)).toBe("true");

    // Re-hydrating from storage preserves true.
    resetSoundCueForTests();
    expect(soundCueStore.getState().enabled).toBe(true);

    // No-op safely when AudioContext is absent in JSDOM.
    (window as Window & { AudioContext?: unknown }).AudioContext = undefined;
    expect(() => playGentleAttentionChime("done")).not.toThrow();

    setSoundCueEnabled(false);
    expect(soundCueStore.getState().enabled).toBe(false);
    expect(localStorage.getItem(SOUND_CUE_STORAGE_KEY)).toBe("false");
  });

  it("synthesizes soft sine tones via Web Audio only when enabled and fires on new attention events", () => {
    const oscillators: Array<{ type: string; freq: number; started: boolean; stopped: boolean }> = [];
    class FakeAudioContext {
      currentTime = 1.0;
      state = "running";
      destination = {};
      createOscillator() {
        const record = { type: "", freq: 0, started: false, stopped: false };
        oscillators.push(record);
        return {
          set type(v: string) {
            record.type = v;
          },
          frequency: {
            setValueAtTime: (freq: number) => {
              record.freq = freq;
            },
          },
          connect: vi.fn(),
          start: () => {
            record.started = true;
          },
          stop: () => {
            record.stopped = true;
          },
        };
      }
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
      close = vi.fn().mockResolvedValue(undefined);
    }

    (window as Window & { AudioContext?: unknown }).AudioContext = FakeAudioContext;

    const store = createStore(() => ({
      status: "online" as string,
      sessions: byId(session("s1", { state: "running" })),
    }));
    const connection = { computer: { key: "desktop:local" }, store } as unknown as Connection;

    const stop = startSessionAttention({
      post: () => true,
      subscribeConnection: (listener) => {
        listener(connection);
        return () => {};
      },
    });

    // Disabled by default -> silent on waiting transition.
    store.setState({ sessions: byId(session("s1", { state: "waiting" })) });
    expect(oscillators).toHaveLength(0);

    // Enable sound cue -> waiting & completion trigger gentle sine harmonics.
    setSoundCueEnabled(true);
    store.setState({ sessions: byId(session("s1", { state: "running" })) });
    store.setState({ sessions: byId(session("s1", { state: "waiting" })) });
    expect(oscillators).toHaveLength(2);
    expect(oscillators.every((osc) => osc.type === "sine" && osc.started && osc.stopped)).toBe(true);

    store.setState({ sessions: byId(session("s1", { state: "running" })) });
    store.setState({ sessions: byId(session("s1", { state: "idle" })) });
    expect(oscillators).toHaveLength(4);

    stop();
  });
});

describe("composer send-key preference store", () => {
  beforeEach(() => {
    localStorage.removeItem(COMPOSER_SEND_KEY_STORAGE_KEY);
    resetComposerSendKeyForTests();
  });

  afterEach(() => {
    localStorage.removeItem(COMPOSER_SEND_KEY_STORAGE_KEY);
    resetComposerSendKeyForTests();
  });

  it("defaults to enter, persists under linkshell.desktop.composerSendKey, and validates values", () => {
    expect(composerSendKeyStore.getState().mode).toBe("enter");

    setComposerSendKey("mod-enter");
    expect(composerSendKeyStore.getState().mode).toBe("mod-enter");
    expect(localStorage.getItem(COMPOSER_SEND_KEY_STORAGE_KEY)).toBe("mod-enter");

    resetComposerSendKeyForTests();
    expect(composerSendKeyStore.getState().mode).toBe("mod-enter");

    localStorage.setItem(COMPOSER_SEND_KEY_STORAGE_KEY, "invalid-mode");
    resetComposerSendKeyForTests();
    expect(composerSendKeyStore.getState().mode).toBe("enter");

    setComposerSendKey("enter");
    expect(localStorage.getItem(COMPOSER_SEND_KEY_STORAGE_KEY)).toBe("enter");
  });
});

describe("native desktop bridge helpers, unsaved work, and shortcuts", () => {
  const originalDesktop = window.linkshellDesktop;
  let posted: DesktopMessage[] = [];

  beforeEach(() => {
    posted = [];
    clearUnsavedWorkForTests();
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      postMessage(message: DesktopMessage) {
        posted.push(message);
      },
    };
  });

  afterEach(() => {
    clearUnsavedWorkForTests();
    window.linkshellDesktop = originalDesktop;
  });

  it("posts typed window meta, taskbar progress, and menubar attention messages", () => {
    setDesktopWindowMeta({
      title: "Fix Build — LinkShell",
      representedPath: "/Users/dev/project",
      documentEdited: true,
    });
    setDesktopTaskbarProgress("waiting");
    setDesktopTaskbarProgress("running", 0.5);
    updateDesktopMenuBarAttention({
      waitingCount: 1,
      runningCount: 2,
      items: [
        {
          id: "desktop:local:s1",
          label: "Fix Build",
          kind: "waiting",
          computerKey: "desktop:local",
          sessionId: "s1",
        },
      ],
    });

    expect(posted).toEqual([
      {
        action: "setWindowMeta",
        title: "Fix Build — LinkShell",
        representedPath: "/Users/dev/project",
        documentEdited: true,
      },
      { action: "setTaskbarProgress", state: "waiting" },
      { action: "setTaskbarProgress", state: "running", value: 0.5 },
      {
        action: "setMenuBarAttention",
        waitingCount: 1,
        runningCount: 2,
        items: [
          {
            id: "desktop:local:s1",
            label: "Fix Build",
            kind: "waiting",
            computerKey: "desktop:local",
            sessionId: "s1",
          },
        ],
      },
    ]);
  });

  it("syncs macOS documentEdited automatically only on 0 <-> >0 unsaved work transitions", () => {
    const releaseA = registerUnsavedWork("file-a.ts");
    const releaseB = registerUnsavedWork("file-b.ts");
    expect(posted).toEqual([{ action: "setWindowMeta", documentEdited: true }]);

    releaseA();
    expect(posted).toHaveLength(1);

    releaseB();
    expect(posted).toEqual([
      { action: "setWindowMeta", documentEdited: true },
      { action: "setWindowMeta", documentEdited: false },
    ]);
  });

  it("puts Allow and Deny on a command's notification and answers only the request still waiting", async () => {
    const respond = vi.fn(async () => {});
    const permission = { requestId: "r1", title: "Run command", detail: "npm test", tool: { kind: "execute" as const }, options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }, { optionId: "decline", name: "Decline", kind: "reject_once" as const }] };
    const store = createStore(() => ({ status: "online" as string, sessions: byId(session("s1", { state: "running" })), respond }));
    const connection = { computer: { key: "desktop:local" }, store } as unknown as Connection;
    const stop = startSessionAttention({ subscribeConnection: (listener) => { listener(connection); return () => {}; } });
    store.setState({ sessions: byId(session("s1", { state: "waiting", pendingPermissions: 1, permission })) });
    expect(posted).toContainEqual(expect.objectContaining({ action: "notify", approval: expect.objectContaining({ requestId: "r1", text: "npm test" }) }));

    const answer = { command: "respond-permission" as const, computerKey: "desktop:local", sessionId: "s1", optionId: "accept" };
    dispatchDesktopCommand({ ...answer, requestId: "r1" });
    expect(respond).toHaveBeenCalledWith("s1", "r1", "accept");

    const opened = vi.fn();
    const onCommand = (event: Event) => opened((event as CustomEvent).detail);
    window.addEventListener("linkshell-desktop-command", onCommand);
    respond.mockClear();
    dispatchDesktopCommand({ ...answer, requestId: "old" });
    expect(respond).not.toHaveBeenCalled();
    expect(opened).toHaveBeenCalledWith({ command: "open-session", computerKey: "desktop:local", sessionId: "s1" });
    window.removeEventListener("linkshell-desktop-command", onCommand);
    stop();
  });

  it("drives native taskbar progress and menubar attention from startSessionAttention", () => {
    const store = createStore(() => ({
      status: "online" as string,
      sessions: byId(
        session("s-wait", { state: "waiting", title: "Needs Approval", updatedAt: 200 }),
        session("s-run", { state: "running", title: "Building App", updatedAt: 150 }),
      ),
    }));
    const connection = { computer: { key: "desktop:local" }, store } as unknown as Connection;

    const stop = startSessionAttention({
      subscribeConnection: (listener) => {
        listener(connection);
        return () => {};
      },
    });

    expect(posted).toContainEqual({ action: "badge", count: 1 });
    expect(posted).toContainEqual({ action: "setTaskbarProgress", state: "waiting" });
    expect(posted).toContainEqual({
      action: "setMenuBarAttention",
      waitingCount: 1,
      runningCount: 1,
      items: [
        {
          id: "desktop:local:s-wait",
          label: "Needs Approval",
          kind: "waiting",
          computerKey: "desktop:local",
          sessionId: "s-wait",
        },
        {
          id: "desktop:local:s-run",
          label: "Building App",
          kind: "running",
          computerKey: "desktop:local",
          sessionId: "s-run",
        },
      ],
    });

    posted.length = 0;
    stop();
    expect(posted).toContainEqual({ action: "setTaskbarProgress", state: "none" });
    expect(posted).toContainEqual({
      action: "setMenuBarAttention",
      waitingCount: 0,
      runningCount: 0,
      items: [],
    });
  });

  it("registers reopenTab, goToLine, quoteSelection shortcuts and new native menu commands", () => {
    expect(formatShortcut(DESKTOP_SHORTCUTS.reopenTab, "macos")).toBe("⇧⌘T");
    expect(formatShortcut(DESKTOP_SHORTCUTS.goToLine, "macos")).toBe("⌘G");
    expect(formatShortcut(DESKTOP_SHORTCUTS.quoteSelection, "macos")).toBe("⌘L");
    expect(DESKTOP_SHORTCUT_META.reopenTab.section).toBe("navigation");
    expect(DESKTOP_SHORTCUT_META.goToLine.section).toBe("session");
    expect(DESKTOP_SHORTCUT_META.quoteSelection.section).toBe("session");

    const seen: string[] = [];
    const onReopen = (event: Event) => {
      seen.push("reopen");
      event.preventDefault();
    };
    const onGoToLine = () => {
      seen.push("goToLine");
    };
    const onQuote = (event: Event) => {
      seen.push("quote");
      event.preventDefault();
    };
    window.addEventListener(REOPEN_TAB_EVENT, onReopen);
    window.addEventListener(GO_TO_LINE_EVENT, onGoToLine);
    window.addEventListener(QUOTE_SELECTION_EVENT, onQuote);
    try {
      expect(requestReopenTab()).toBe(true);
      requestGoToLine();
      expect(requestQuoteSelection()).toBe(true);
      expect(seen).toEqual(["reopen", "goToLine", "quote"]);
    } finally {
      window.removeEventListener(REOPEN_TAB_EVENT, onReopen);
      window.removeEventListener(GO_TO_LINE_EVENT, onGoToLine);
      window.removeEventListener(QUOTE_SELECTION_EVENT, onQuote);
    }

    const received: unknown[] = [];
    const listener = (event: Event) => received.push((event as CustomEvent).detail);
    window.addEventListener("linkshell-desktop-command", listener);
    try {
      dispatchDesktopCommand({ command: "command-center" });
      dispatchDesktopCommand({ command: "toggle-inspector" });
      dispatchDesktopCommand({ command: "toggle-bottom-terminal" });
      dispatchDesktopCommand({ command: "reopen-closed-tab" });
      dispatchDesktopCommand({ command: "go-back" });
      dispatchDesktopCommand({ command: "go-forward" });
      dispatchDesktopCommand({ command: "shortcuts-help" });
      expect(received).toHaveLength(7);
    } finally {
      window.removeEventListener("linkshell-desktop-command", listener);
    }
  });
});
