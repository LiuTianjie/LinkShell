import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientActions, ClientState, ClientStore, HostLink, HostStreams } from "@linkshell/client-core";
import type { Terminal as Xterm } from "@xterm/xterm";
import type { TerminalInfo } from "@linkshell/wire";
import { createStore } from "zustand/vanilla";
import type { Computer, Connection } from "../src/core/connections";
import { engine } from "../src/core/engine";
import { I18nProvider, setDesktopLocalePreference } from "../src/core/i18n";
import { resetDesktopStorageForTests } from "../src/core/storage";
import { replayTerminal, type ReplayTerminal } from "../src/core/terminal-replay";
import { TerminalStageHost } from "../src/features/inspector/TerminalPanel";
import {
  getTerminalStageController,
  resetTerminalStagesForTests,
} from "../src/features/inspector/terminal-runtime";
import {
  StepWheelAccumulator,
  attachXtermScrollController,
  classifyWheelGesture,
  createRafWriteBatcher,
  estimateTerminalGrid,
} from "../src/features/inspector/terminal-scroll";
import { DialogProvider } from "../src/primitives";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeMockConnection(
  callImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
): {
  connection: Connection;
  callSpy: ReturnType<typeof vi.fn>;
  emit: (method: string, payload: unknown) => void;
  goOnline: () => void;
} {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const onlineListeners = new Set<() => void>();
  const callSpy = vi.fn(callImpl);

  const computer: Computer = {
    key: "comp-term-ux",
    label: "MacBook Pro",
    source: "local",
    online: true,
    locked: false,
    machine: {
      machineId: "m-ux",
      hostname: "Studio",
      platform: "darwin",
      protocol: 5,
      home: "/Users/dev",
      agents: [],
    },
  } as unknown as Computer;

  const store = createStore<ClientState & ClientActions>(() => ({
    status: "online",
    machine: {
      machineId: "m-ux",
      hostname: "Studio",
      platform: "darwin",
      hostVersion: "2.0.0",
      protocol: 5,
      features: ["sessionTerminals"],
      home: "/Users/dev",
      agents: [],
    },
    sessions: {},
    views: {},
    subagentViews: {},
    subagents: {},
    tasks: {},
    sides: {},
    projects: [],
  } as unknown as ClientState & ClientActions)) as unknown as ClientStore;

  const link = {
    status: "online",
    call: callSpy,
    onOnline: (fn: () => void) => {
      onlineListeners.add(fn);
      return () => onlineListeners.delete(fn);
    },
    on: (method: string, fn: (payload: unknown) => void) => {
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      set.add(fn);
      return () => set?.delete(fn);
    },
  } as unknown as HostLink;

  const connection: Connection = {
    computer,
    link,
    streams: {} as HostStreams,
    store,
    sessions: {
      acquire: () => () => undefined,
      close: () => undefined,
    } as unknown as Connection["sessions"],
  };

  engine.state.setState({
    computers: [computer],
    localComputer: computer,
    connection,
    ready: true,
  });

  return {
    connection,
    callSpy,
    emit(method, payload) {
      for (const fn of listeners.get(method) ?? []) fn(payload);
    },
    goOnline() {
      for (const fn of [...onlineListeners]) fn();
    },
  };
}

describe("Terminal precision scrolling, write batching & lifecycle polish", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetDesktopStorageForTests();
    setDesktopLocalePreference("zh");
    resetTerminalStagesForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    resetTerminalStagesForTests();
    vi.restoreAllMocks();
  });

  it("classifies continuous trackpad gestures (including momentum tails & fast flicks) separately from notched mouse wheels", () => {
    // Fractional pixel delta -> trackpad
    const s1 = classifyWheelGesture({ deltaX: 0, deltaY: 3.5, deltaMode: 0 }, -Infinity, 100);
    expect(s1.kind).toBe("trackpad");

    // Fast integer flick frame 12ms later inside the same trackpad gesture stays trackpad
    const s2 = classifyWheelGesture({ deltaX: 0, deltaY: 120, deltaMode: 0, wheelDeltaY: -360 }, s1.trackpadAt, 112);
    expect(s2.kind).toBe("trackpad");

    // Standalone notched USB wheel click after idle pause -> discrete
    const s3 = classifyWheelGesture({ deltaX: 0, deltaY: 120, deltaMode: 0, wheelDeltaY: -120 }, s2.trackpadAt, 600);
    expect(s3.kind).toBe("discrete");

    // DOM_DELTA_LINE -> discrete
    const s4 = classifyWheelGesture({ deltaX: 0, deltaY: 3, deltaMode: 1 }, s1.trackpadAt, 105);
    expect(s4.kind).toBe("discrete");
  });

  it("accumulates 1:1 cell steps in Alternate Screen / TUIs, emits multi-line flicks, and resets instantly on direction reversal", () => {
    const accum = new StepWheelAccumulator();
    const cellH = 16;

    // Two 9px trackpad frames -> 18px -> 1 step down (+2px remainder)
    expect(accum.consume({ deltaX: 0, deltaY: 9, deltaMode: 0 }, cellH, 24, 100)).toBe(0);
    expect(accum.consume({ deltaX: 0, deltaY: 9, deltaMode: 0 }, cellH, 24, 110)).toBe(1);

    // Fast flick of 64px -> 4 full steps emitted in one frame (never capped to 1 like stock xterm 6.0.0!)
    expect(accum.consume({ deltaX: 0, deltaY: 64, deltaMode: 0 }, cellH, 24, 120)).toBe(4);

    // Reversing direction (-16px) responds immediately without having to unwind positive remainder
    expect(accum.consume({ deltaX: 0, deltaY: -16, deltaMode: 0 }, cellH, 24, 130)).toBe(-1);

    // Discrete wheel notch (100px, after idle gap) maps to ~3 lines
    expect(
      accum.consume({ deltaX: 0, deltaY: 100, deltaMode: 0, wheelDeltaY: -120 }, cellH, 24, 800),
    ).toBe(3);
  });

  it("batches high-frequency output chunks onto requestAnimationFrame while keeping 0ms leading-edge interactive echo", () => {
    const writes: string[] = [];
    const rafQueue: FrameRequestCallback[] = [];
    const batcher = createRafWriteBatcher((chunk) => writes.push(chunk), {
      maxBatchBytes: 64,
      requestFrame: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelFrame: () => {
        rafQueue.length = 0;
      },
    });

    // 1st chunk while idle writes immediately on leading edge (0ms typing echo lag!)
    batcher.enqueue("a");
    expect(writes).toEqual(["a"]);
    expect(rafQueue).toHaveLength(1);

    // Subsequent burst chunks within the same display frame coalesce into 1 write
    batcher.enqueue("b");
    batcher.enqueue("c");
    batcher.enqueue("d");
    expect(writes).toEqual(["a"]);

    // Next animation frame drains "bcd" in one combined write
    const tick1 = rafQueue.shift()!;
    tick1(16);
    expect(writes).toEqual(["a", "bcd"]);

    // Exceeding maxBatchBytes flushes immediately without waiting for frame boundary
    batcher.enqueue("x".repeat(40));
    batcher.enqueue("y".repeat(30));
    expect(writes).toEqual(["a", "bcd", `${"x".repeat(40)}${"y".repeat(30)}`]);

    // Idle cool-down frame re-opens 0ms leading-edge gate
    while (rafQueue.length > 0) {
      const next = rafQueue.shift()!;
      next(32);
    }
    batcher.enqueue("z");
    expect(writes.at(-1)).toBe("z");
    batcher.dispose();
  });

  it("drives sub-row pixel transforms, 1px breakaway scroll-lock with IMarker pinning, and alt-screen arrow batching", () => {
    const mountEl = document.createElement("div");
    const screenEl = document.createElement("div");
    screenEl.className = "xterm-screen";
    mountEl.appendChild(screenEl);
    document.body.appendChild(mountEl);

    const scrollListeners: Array<() => void> = [];
    const writeParsedListeners: Array<() => void> = [];
    const bufferChangeListeners: Array<(buf: unknown) => void> = [];

    const mockBuffer = {
      type: "normal" as "normal" | "alternate",
      baseY: 100,
      viewportY: 100,
      cursorY: 5,
      length: 124,
    };
    let trackedMarkerLine = 0;
    const bufferService = { isUserScrolling: false };
    const scrollablePositions: number[] = [];

    const fakeTerm = {
      rows: 24,
      cols: 80,
      options: {
        fontSize: 16,
        lineHeight: 1.25,
        scrollOnUserInput: true,
        macOptionClickForcesSelection: true,
      },
      modes: {
        mouseTrackingMode: "none",
        applicationCursorKeysMode: false,
      },
      buffer: {
        get active() {
          return mockBuffer;
        },
        onBufferChange: (cb: (buf: unknown) => void) => {
          bufferChangeListeners.push(cb);
          return { dispose: () => undefined };
        },
      },
      _core: {
        screenElement: screenEl,
        _renderService: {
          dimensions: { css: { cell: { width: 9, height: 20 } } },
        },
        _bufferService: bufferService,
        _viewport: {
          _latestYDisp: 100,
          _suppressOnScrollHandler: false,
          _scrollableElement: {
            getScrollPosition: () => ({ scrollTop: mockBuffer.viewportY * 20 }),
            setScrollPosition: ({ scrollTop }: { scrollTop: number }) => {
              scrollablePositions.push(scrollTop);
            },
          },
        },
      },
      attachCustomWheelEventHandler: vi.fn(),
      scrollToLine: (line: number) => {
        mockBuffer.viewportY = line;
      },
      scrollToBottom: () => {
        mockBuffer.viewportY = mockBuffer.baseY;
      },
      registerMarker: (offset: number) => {
        trackedMarkerLine = mockBuffer.baseY + mockBuffer.cursorY + offset;
        return {
          id: 1,
          get line() {
            return trackedMarkerLine;
          },
          isDisposed: false,
          onDispose: () => ({ dispose: () => undefined }),
          dispose: () => undefined,
        };
      },
      onScroll: (cb: () => void) => {
        scrollListeners.push(cb);
        return { dispose: () => undefined };
      },
      onWriteParsed: (cb: () => void) => {
        writeParsedListeners.push(cb);
        return { dispose: () => undefined };
      },
    } as unknown as Xterm;

    const sentInputs: string[] = [];
    const lockStates: boolean[] = [];
    const ctrl = attachXtermScrollController(fakeTerm, mountEl, {
      onSendInput: (data) => sentInputs.push(data),
      onScrollLockChange: (locked) => lockStates.push(locked),
    });

    // 1. Sub-row upward trackpad gesture (-6px on 20px cell -> <0.5 cell!) immediately engages scroll-lock & sub-row GPU shift!
    mountEl.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -6, deltaMode: 0, bubbles: true, cancelable: true }),
    );
    expect(ctrl.isScrollLocked()).toBe(true);
    expect(bufferService.isUserScrolling).toBe(true);
    expect(lockStates).toEqual([true]);
    expect(screenEl.style.transform).toBe("translate3d(0, 6.00px, 0)");

    // 2. High-speed streaming output arrives (+50 lines, and 10 lines recycled at ring-buffer limit):
    // pinned line shifts from 100 -> 90 and sub-row transform stays rock-solid without yanking to bottom!
    mockBuffer.baseY = 140;
    trackedMarkerLine = 90;
    for (const cb of writeParsedListeners) cb();
    expect(ctrl.isScrollLocked()).toBe(true);
    expect(mockBuffer.viewportY).toBe(90);
    expect(screenEl.style.transform).toBe("translate3d(0, 6.00px, 0)");

    // 3. Typing user input snaps cleanly back to bottom and clears sub-row transform
    ctrl.notifyUserInput();
    expect(ctrl.isScrollLocked()).toBe(false);
    expect(mockBuffer.viewportY).toBe(140);
    expect(screenEl.style.transform).toBe("");

    // 4. Switching to Alternate Screen (`less` / `vim`) clears transform and batches multi-line wheel into arrow keys
    mockBuffer.type = "alternate";
    mockBuffer.baseY = 0;
    mockBuffer.viewportY = 0;
    for (const cb of bufferChangeListeners) cb(mockBuffer);

    mountEl.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -60, deltaMode: 0, bubbles: true, cancelable: true }),
    );
    expect(sentInputs).toEqual(["\x1b[A\x1b[A\x1b[A"]);

    ctrl.dispose();
    mountEl.remove();
  });

  it("defers term.reset() during snapshot restore until the first network chunk arrives so reconnecting screens never flash blank", async () => {
    const events: string[] = [];
    const fakeTarget: ReplayTerminal = {
      reset: () => events.push("reset"),
      resize: (c, r) => events.push(`resize:${c}x${r}`),
      write: (data, cb) => {
        events.push(`write:${data}`);
        cb();
      },
    };

    let releaseNetworkPage!: () => void;
    const networkGate = new Promise<void>((resolve) => {
      releaseNetworkPage = resolve;
    });

    const replayPromise = replayTerminal(
      fakeTarget,
      {
        reset: true,
        replay: "",
        terminal: { cols: 80, rows: 24 },
        state: { snapshotId: "snap-1", length: 5, frame: 9, cols: 110, rows: 32 },
      },
      async () => ({ frames: [], nextFrame: 0, done: true }),
      () => true,
      {
        loadState: async () => {
          events.push("network-fetch-start");
          await networkGate;
          events.push("network-fetch-done");
          return { data: "hello", nextOffset: 5, done: true };
        },
      },
    );

    await Promise.resolve();
    // While waiting on WAN `terminals.state`, existing screen MUST NOT have been wiped by reset()!
    expect(events).toEqual(["network-fetch-start"]);

    releaseNetworkPage();
    await replayPromise;
    expect(events).toEqual([
      "network-fetch-start",
      "network-fetch-done",
      "reset",
      "resize:110x32",
      "write:hello",
    ]);
  });

  it("pre-measures container dims on createTerminal, uses 1-RTT attach, preserves eager keystrokes, auto-focuses without stealing composer focus, and renders Jump-to-Bottom when scroll-locked", async () => {
    let attachResolve!: (val: unknown) => void;
    const createdTerminals: TerminalInfo[] = [];

    const rig = makeMockConnection(async (method, params) => {
      if (method === "terminals.list") {
        return { terminals: [...createdTerminals] };
      }
      if (method === "terminals.create") {
        const id = createdTerminals.length === 0 ? "t-manual" : `t-${createdTerminals.length + 1}`;
        const info: TerminalInfo = {
          id,
          cwd: String(params?.cwd ?? "/Users/dev"),
          cols: Number(params?.cols ?? 80),
          rows: Number(params?.rows ?? 24),
          createdAt: Date.now(),
          activeAt: Date.now(),
          title: "zsh",
        };
        createdTerminals.push(info);
        return { terminal: info };
      }
      if (method === "terminals.attach") {
        if (params?.terminalId === "t-manual") {
          return await new Promise((resolve) => {
            attachResolve = resolve;
          });
        }
        return {
          terminal: createdTerminals.find((t) => t.id === params?.terminalId) ?? createdTerminals[0],
          replay: "prompt$ ",
          reset: false,
          seq: 1,
          recording: { afterFrame: 1, throughFrame: 1 },
        };
      }
      return {};
    });

    const grid = estimateTerminalGrid({
      widthPx: 920,
      heightPx: 420,
      fontSize: 13,
      fontFamily: "Menlo, monospace",
      dpr: 2,
    });
    expect(grid).not.toBeNull();
    expect(grid!.cols).toBeGreaterThan(85);
    expect(grid!.rows).toBeGreaterThan(20);

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <TerminalStageHost
              stageKey="stage-ux"
              computerKey="comp-term-ux"
              connection={rig.connection}
              online
              dockPosition="standalone"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });

    const controller = getTerminalStageController("stage-ux", "comp-term-ux");
    Object.defineProperty(controller.stageEl, "clientWidth", { value: 936, configurable: true });
    Object.defineProperty(controller.stageEl, "clientHeight", { value: 432, configurable: true });

    // User clicks New Terminal -> spawns at measured container grid (NOT 80x24) and uses 1-RTT `fromSeq: 0, fromFrame: 1` attach
    let createdInfo: TerminalInfo | undefined;
    await act(async () => {
      createdInfo = await controller.createTerminal({ cwd: "/Users/dev", autoFocus: "force" });
    });
    expect(createdInfo?.id).toBe("t-manual");
    const createCall = rig.callSpy.mock.calls.find(([m]) => m === "terminals.create");
    expect((createCall?.[1] as { cols: number; rows: number }).cols).toBe(grid!.cols);
    expect((createCall?.[1] as { cols: number; rows: number }).rows).toBe(grid!.rows);

    const attachCall = rig.callSpy.mock.calls.find(([m]) => m === "terminals.attach");
    expect(attachCall?.[1]).toMatchObject({
      terminalId: "t-manual",
      fromSeq: 0,
      fromFrame: 1,
      replayFormat: "frames-v1",
      snapshot: true,
    });

    // Eager keystroke typed BEFORE `terminals.attach` finishes is queued and delivered once attach completes!
    const headlessScreen = container.querySelector<HTMLElement>(
      '[data-terminal-id="t-manual"] .xterm-headless-screen',
    )!;
    expect(headlessScreen).not.toBeNull();
    headlessScreen.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    headlessScreen.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    headlessScreen.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await act(async () => {
      attachResolve({
        terminal: createdInfo,
        replay: "",
        reset: false,
        seq: 0,
        recording: { afterFrame: 1, throughFrame: 1 },
      });
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(rig.callSpy).toHaveBeenCalledWith("terminals.input", {
      terminalId: "t-manual",
      data: "ls\r",
    });
    expect(document.activeElement).toBe(headlessScreen);

    // Passive focus guard: never steal focus away from a focused composer textarea!
    const fakeComposer = document.createElement("textarea");
    document.body.appendChild(fakeComposer);
    fakeComposer.focus();
    expect(document.activeElement).toBe(fakeComposer);
    await act(async () => {
      await controller.createTerminal({ cwd: "/Users/dev", autoFocus: "if-idle" });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.activeElement).toBe(fakeComposer);
    fakeComposer.remove();

    // Scroll-lock surfaces the Jump-to-Bottom control and clicking it unlocks & scrolls to bottom
    const activeId = controller.store.getState().activeId!;
    const activeScreen = container.querySelector<HTMLElement>(
      `[data-terminal-id="${activeId}"] .xterm-headless-screen`,
    )!;
    expect(container.querySelector('[data-testid="terminal-jump-bottom"]')).toBeNull();

    await act(async () => {
      // Simulate scroll-locked history offset via LRU save + restore
      (controller as unknown as { setScrollLocked: (id: string, v: boolean) => void }).setScrollLocked(
        activeId,
        true,
      );
    });
    const jumpBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-jump-bottom"]',
    )!;
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn.textContent).toContain("回到底部");

    await act(async () => {
      jumpBtn.click();
    });
    expect(container.querySelector('[data-testid="terminal-jump-bottom"]')).toBeNull();
    expect(document.activeElement).toBe(activeScreen);
  });
});
