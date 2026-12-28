import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { emptyView, type ClientStore, type SessionView, type TimelineItem } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import { DESKTOP_LOCAL } from "../src/bridge/desktop-bridge";
import { TimelineView } from "../src/features/session/TimelineView";
import type { Connection } from "../src/core";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeConversationItems(count: number, startIdx = 0): TimelineItem[] {
  const baseTs = 1_700_000_000_000;
  const items: TimelineItem[] = [];
  for (let i = 0; i < count; i++) {
    const idx = startIdx + i;
    if (idx % 2 === 0) {
      items.push({
        kind: "user",
        id: `u-${idx}`,
        blocks: [{ type: "text", text: `User turn ${idx}` }],
        ts: baseTs + idx * 1000,
      });
    } else {
      items.push({
        kind: "agent",
        id: `a-${idx}`,
        text: `Agent response ${idx}`,
        streaming: false,
        ts: baseTs + idx * 1000,
      });
    }
  }
  return items;
}

function makeView(sessionId: string, items: TimelineItem[], startSeq = 0): SessionView {
  return {
    ...emptyView(sessionId),
    startSeq,
    lastSeq: startSeq + items.length,
    items,
    index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
  };
}

function createHarness(
  sessionId: string,
  initialView: SessionView,
  loadEarlier?: (sid: string) => Promise<boolean>,
) {
  const session: SessionSummary = {
    id: sessionId,
    agent: "codex",
    nativeId: sessionId,
    cwd: "/Users/dev/linkshell",
    state: "idle",
    pendingPermissions: 0,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    lastSeq: initialView.lastSeq,
    archived: false,
  };

  const store = createStore<ClientStore>(
    () =>
      ({
        status: "online",
        sessions: { [sessionId]: session },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
        loadingEarlier: {},
        promptProgress: {},
        subagents: {},
        workflows: {},
        loadEarlier: loadEarlier ?? vi.fn(async () => false),
      }) as unknown as ClientStore,
  );

  const connection = {
    computer: { key: DESKTOP_LOCAL, name: "Local" },
    store,
    link: { call: vi.fn(async () => ({})) },
  } as unknown as Connection;

  return { session, store, connection };
}

/**
 * Simulates real flex-column layout inside `.ls-timeline-scroller` / `.ls-timeline-track` so
 * `offsetHeight`, `getBoundingClientRect()`, `scrollHeight`, and `scrollTop` clamping match
 * Chromium for virtualized spacer swaps and variable-height messages.
 */
function attachLayoutSimulator(
  scroller: HTMLDivElement,
  track: HTMLDivElement,
  heightForElement: (el: HTMLElement) => number,
  clientHeight = 800,
  /** A margin below every row: part of the distance to the next row, never of `offsetHeight`. */
  rowMargin = 0,
) {
  const GAP = 8;
  let scrollTop = 0;

  const computeLayout = () => {
    const rects = new Map<Element, { top: number; height: number }>();
    let y = 0;
    let visibleCount = 0;
    for (const child of Array.from(track.children)) {
      const el = child as HTMLElement;
      let h: number;
      if (el.classList.contains("ls-timeline-spacer")) {
        h = Number.parseFloat(el.style.blockSize) || 0;
      } else if (el.classList.contains("ls-timeline-earlier")) {
        h = 36;
      } else {
        h = heightForElement(el);
      }
      if (visibleCount > 0) y += GAP;
      rects.set(el, { top: y, height: h });
      y += h;
      if (el.dataset.entryKey) y += rowMargin;
      visibleCount += 1;
    }
    return { rects, scrollHeight: Math.max(clientHeight, y) };
  };

  const clampScrollTop = (value: number) => {
    const { scrollHeight } = computeLayout();
    const maxTop = Math.max(0, scrollHeight - clientHeight);
    return Math.max(0, Math.min(maxTop, value));
  };

  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    get: () => computeLayout().scrollHeight,
  });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => clampScrollTop(scrollTop),
    set: (value: number) => {
      scrollTop = clampScrollTop(value);
    },
  });
  const origOffsetHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  const origGetBCR = Element.prototype.getBoundingClientRect;

  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get() {
      if (this.parentElement === track) {
        return computeLayout().rects.get(this)?.height ?? 0;
      }
      return origOffsetHeightDesc?.get?.call(this) ?? 0;
    },
  });

  Element.prototype.getBoundingClientRect = function () {
    if (this === scroller) {
      return { top: 0, bottom: clientHeight, left: 0, right: 800, width: 800, height: clientHeight } as DOMRect;
    }
    if (this.parentElement === track) {
      const curScrollTop = clampScrollTop(scrollTop);
      const box = computeLayout().rects.get(this) ?? { top: 0, height: 0 };
      const top = box.top - curScrollTop;
      return {
        top,
        bottom: top + box.height,
        left: 0,
        right: 780,
        width: 780,
        height: box.height,
      } as DOMRect;
    }
    return origGetBCR.call(this);
  };

  return {
    syncChildren: () => {},
    getVisibleEntryIds: () => {
      const curScrollTop = clampScrollTop(scrollTop);
      const { rects } = computeLayout();
      const ids: string[] = [];
      for (const child of Array.from(track.children)) {
        const el = child as HTMLElement;
        const key = el.dataset.entryKey;
        if (!key) continue;
        const box = rects.get(el);
        if (!box) continue;
        const top = box.top - curScrollTop;
        const bottom = top + box.height;
        if (bottom > 0 && top < clientHeight) ids.push(key);
      }
      return ids;
    },
    disconnect: () => {
      if (origOffsetHeightDesc) {
        Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeightDesc);
      }
      Element.prototype.getBoundingClientRect = origGetBCR;
    },
  };
}

describe("TimelineView scrollback & virtualization stability", () => {
  let container: HTMLDivElement;
  let root: Root;
  let resizeCallbacks: Array<{ target: Element; callback: ResizeObserverCallback }>;
  const origResizeObserver = globalThis.ResizeObserver;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    resizeCallbacks = [];

    globalThis.ResizeObserver = class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        resizeCallbacks.push({ target, callback: this.cb });
      }
      unobserve() {}
      disconnect() {
        resizeCallbacks = resizeCallbacks.filter((entry) => entry.callback !== this.cb);
      }
    } as unknown as typeof ResizeObserver;

    // Run rAF synchronously in tests via microtask/timeout so viewport sync behaves like a frame tick.
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 0)) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as unknown as typeof cancelAnimationFrame;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    globalThis.ResizeObserver = origResizeObserver;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  });

  const fireResizeOn = (target: Element) => {
    for (const entry of [...resizeCallbacks]) {
      if (entry.target === target) {
        entry.callback([], {} as ResizeObserver);
      }
    }
  };

  it("scrolls up smoothly through a long virtualized session with tall agent replies without flashing blank or snapping back to the bottom", async () => {
    const sessionId = "codex:s-virt-tall";
    // 60 items >= VIRTUALIZE_MIN_ENTRIES (48); every agent reply is 1,200px tall (far above default estimate).
    const items = makeConversationItems(60);
    const { session, connection } = createHarness(sessionId, makeView(sessionId, items));

    await act(async () => {
      root.render(<TimelineView connection={connection} session={session} />);
    });
    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;

    const sim = attachLayoutSimulator(scroller, track, (el) => {
      const key = el.dataset.entryKey ?? "";
      return key.startsWith("a-") ? 1200 : 88;
    });

    // Trigger initial scroller ResizeObserver so `isVirtualized` turns on and settles at the bottom.
    await act(async () => {
      fireResizeOn(scroller);
    });
    await act(async () => {
      await flushAsync();
    });
    sim.syncChildren();

    // Virtualized rows must not carry `data-historical="true"` (avoids content-visibility: auto 72px poisoning).
    expect(track.querySelectorAll('[data-historical="true"]').length).toBe(0);
    expect(sim.getVisibleEntryIds().length).toBeGreaterThan(0);

    // Start scrolling upward repeatedly in 400px increments.
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
    });

    const visitedTopIndices: number[] = [];
    for (let step = 0; step < 25; step++) {
      const beforeIds = sim.getVisibleEntryIds();
      expect(beforeIds.length).toBeGreaterThan(0);
      const topIdxBefore = Number(beforeIds[0]!.split("-")[1]);
      visitedTopIndices.push(topIdxBefore);

      await act(async () => {
        scroller.scrollTop = Math.max(0, scroller.scrollTop - 400);
        scroller.dispatchEvent(new Event("scroll"));
      });
      await act(async () => {
        await flushAsync();
      });
      sim.syncChildren();
      await act(async () => {
        fireResizeOn(track);
      });
      await act(async () => {
        await flushAsync();
      });
      sim.syncChildren();

      const afterIds = sim.getVisibleEntryIds();
      // Never flash blank white spacer!
      expect(afterIds.length).toBeGreaterThan(0);
      const topIdxAfter = Number(afterIds[0]!.split("-")[1]);
      // Scrolling up must never snap back down to later messages near the bottom.
      expect(topIdxAfter).toBeLessThanOrEqual(topIdxBefore);
      if (scroller.scrollTop === 0) break;
    }

    // Confirm we actually made steady upward progress past the initial tail.
    expect(visitedTopIndices[visitedTopIndices.length - 1]!).toBeLessThan(visitedTopIndices[0]! - 8);
    sim.disconnect();
  });

  it("settles when rows have margins: the window's last row is not measured two ways in turn (React #185)", async () => {
    const sessionId = "codex:s-virt-margins";
    const items = makeConversationItems(120);
    const { session, connection } = createHarness(sessionId, makeView(sessionId, items));
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error ?? event.message);
    window.addEventListener("error", onError);
    const consoleError = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args[0]);
    });

    await act(async () => {
      root.render(<TimelineView connection={connection} session={session} />);
    });
    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;
    // Short rows with a margin that is a large share of their height, as folded tool rows have.
    const sim = attachLayoutSimulator(scroller, track, () => 30, 800, 14);

    try {
      await act(async () => {
        fireResizeOn(scroller);
      });
      await act(async () => {
        await flushAsync();
      });
      await act(async () => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      });

      for (let step = 0; step < 60; step++) {
        await act(async () => {
          scroller.scrollTop = Math.max(0, scroller.scrollTop - (step % 3 === 2 ? -90 : 170));
          scroller.dispatchEvent(new Event("scroll"));
        });
        await act(async () => {
          fireResizeOn(track);
        });
        await act(async () => {
          await flushAsync();
        });
        expect(container.querySelector(".ls-timeline-track")).not.toBeNull();
        expect(sim.getVisibleEntryIds().length).toBeGreaterThan(0);
      }

      // Left alone, the list is still: no pass measures a row to a height it did not have before.
      const before = track.innerHTML;
      for (let pass = 0; pass < 6; pass++) {
        await act(async () => {
          fireResizeOn(track);
        });
        await act(async () => {
          await flushAsync();
        });
      }
      expect(track.innerHTML).toBe(before);
      expect(errors.filter((error) => /Maximum update depth|#185/.test(String(error)))).toEqual([]);
    } finally {
      consoleError.mockRestore();
      window.removeEventListener("error", onError);
      sim.disconnect();
    }
    // Sixty scroll steps through the layout simulator: takes ~11s on fast Apple Silicon and >20s on busy CI runners.
  }, 60_000);

  it("stays detached through a small scroll reversal and resumes only at the actual end", async () => {
    const sessionId = "codex:s-gentle-up";
    const items = makeConversationItems(16);
    const { session, store, connection } = createHarness(sessionId, makeView(sessionId, items));

    await act(async () => {
      root.render(<TimelineView connection={connection} session={session} />);
    });
    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;

    let tailExtraHeight = 0;
    const sim = attachLayoutSimulator(scroller, track, (el) => {
      const key = el.dataset.entryKey ?? "";
      if (key === "a-15") return 600 + tailExtraHeight;
      return key.startsWith("a-") ? 400 : 88;
    });

    await act(async () => {
      fireResizeOn(scroller);
    });
    await act(async () => {
      await flushAsync();
    });

    const bottomTop = scroller.scrollTop;
    expect(bottomTop).toBeGreaterThan(1000);

    // A gentle upward scroll followed by a small trackpad rebound, short of the end.
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -24, bubbles: true }));
      scroller.scrollTop = bottomTop - 24;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      await flushAsync();
    });

    await act(async () => {
      scroller.scrollTop += 4;
      scroller.dispatchEvent(new Event("scroll"));
    });
    // Tail grows (streaming chunk arrives below); scroller must NOT snap back down to bottom.
    tailExtraHeight = 300;
    await act(async () => {
      fireResizeOn(track);
    });
    expect(scroller.scrollTop).toBe(bottomTop - 20);

    // 2. Concurrent upward scroll (-180px) happens BEFORE its scroll event, while ResizeObserver
    // fires for a resize below the viewport. `settle()` must preserve the user's -180px scroll.
    const scrolledUpTop = scroller.scrollTop - 180;
    scroller.scrollTop = scrolledUpTop;
    tailExtraHeight = 500;
    await act(async () => {
      fireResizeOn(track);
    });
    expect(scroller.scrollTop).toBe(scrolledUpTop);

    // 3. Scrolling explicitly DOWN to the end re-engages follow mode.
    await act(async () => {
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
      scroller.dispatchEvent(new Event("scroll"));
    });
    const nextItems = [
      ...items,
      { kind: "agent" as const, id: "a-16", text: "New reply", streaming: false, ts: Date.now() },
    ];
    await act(async () => {
      store.setState((s) => ({
        views: { ...s.views, [sessionId]: makeView(sessionId, nextItems) },
      }));
    });
    await act(async () => {
      await flushAsync();
    });
    expect(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight).toBe(0);

    sim.disconnect();
  });

  it("does not move the reader when a regroup replaces the anchor and the tail expands or contracts", async () => {
    const sid = "regroup";
    let items = makeConversationItems(24);
    const { session, connection, store } = createHarness(sid, makeView(sid, items));
    await act(async () => root.render(<TimelineView connection={connection} session={session} />));
    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;
    let tailHeight = 180;
    const sim = attachLayoutSimulator(scroller, track, el => el.dataset.entryKey === "a-23" ? tailHeight : 180);
    try {
      await act(async () => fireResizeOn(scroller));
      // Native scrolling has started, but ResizeObserver runs before the first scroll event.
      const readingTop = scroller.scrollTop - 1400;
      scroller.scrollTop = readingTop;
      await act(async () => fireResizeOn(track));
      expect(scroller.scrollTop).toBe(readingTop);
      await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
      for (const h of [1200, 180]) {
        const anchor = sim.getVisibleEntryIds()[0];
        expect(anchor).toBeTruthy();
        items = items.map(item => item.id === anchor ? { ...item, id: `${item.id}-regroup` } : item);
        tailHeight = h;
        await act(async () => { store.setState({ views: { [sid]: makeView(sid, items) } }); });
        expect(scroller.scrollTop).toBe(readingTop);
      }
    } finally { sim.disconnect(); }
  });

  it("keeps the anchored row mounted and frozen on screen when loadEarlier prepends history in a virtualized session", async () => {
    const sessionId = "codex:s-virt-prepend";
    const initialItems = makeConversationItems(56, 20);
    let prependDone = false;

    const loadEarlier = vi.fn(async (sid: string) => {
      if (prependDone) return false;
      prependDone = true;
      const older = makeConversationItems(20, 0);
      store.setState((s) => {
        const cur = s.views[sid]!;
        const merged = [...older, ...cur.items];
        return {
          views: { ...s.views, [sid]: makeView(sid, merged, 0) },
        };
      });
      return true;
    });

    const { session, store, connection } = createHarness(
      sessionId,
      makeView(sessionId, initialItems, 100),
      loadEarlier,
    );

    await act(async () => {
      root.render(<TimelineView connection={connection} session={session} />);
    });
    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;

    const sim = attachLayoutSimulator(scroller, track, (el) => {
      const key = el.dataset.entryKey ?? "";
      return key.startsWith("a-") ? 600 : 88;
    });

    await act(async () => {
      fireResizeOn(scroller);
    });
    await act(async () => {
      await flushAsync();
    });
    sim.syncChildren();

    // Scroll all the way near the top of the initial 56 items so `u-20` / `a-21` is visible and
    // triggers `loadEarlier`, which prepends 20 older items (`u-0` .. `a-19`).
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      scroller.scrollTop = 100;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      await flushAsync();
    });
    sim.syncChildren();

    // Record whichever row is visible right before `loadEarlier` resolves (if not already triggered,
    // click the earlier button or check the settled anchor).
    expect(loadEarlier).toHaveBeenCalledTimes(1);
    const visibleAfter = sim.getVisibleEntryIds();
    expect(visibleAfter.length).toBeGreaterThan(0);
    // Viewport must still stay anchored near the original top entries (20+), NOT jump to bottom (70+)
    // and NOT jump to 0 (`u-0`).
    const firstVisibleIdx = Number(visibleAfter[0]!.split("-")[1]);
    expect(firstVisibleIdx).toBeGreaterThanOrEqual(18);
    expect(firstVisibleIdx).toBeLessThanOrEqual(26);

    sim.disconnect();
  });

  it("recovers cleanly without snapping back when jumping straight into an unmeasured top spacer", async () => {
    const sessionId = "codex:s-virt-spacer-jump";
    const items = makeConversationItems(60);
    const { session, connection } = createHarness(sessionId, makeView(sessionId, items));

    await act(async () => {
      root.render(<TimelineView connection={connection} session={session} />);
    });
    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;

    const sim = attachLayoutSimulator(scroller, track, (el) => {
      const key = el.dataset.entryKey ?? "";
      return key.startsWith("a-") ? 1200 : 88;
    });

    await act(async () => {
      fireResizeOn(scroller);
    });
    await act(async () => {
      await flushAsync();
    });

    const tailIdx = Number(sim.getVisibleEntryIds()[0]!.split("-")[1]);

    // Drag scrollbar far into the unmeasured top spacer in one jump.
    await act(async () => {
      scroller.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      scroller.scrollTop = 2000;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      await flushAsync();
    });
    await act(async () => {
      fireResizeOn(track);
      await flushAsync();
    });

    const landedIds = sim.getVisibleEntryIds();
    expect(landedIds.length).toBeGreaterThan(0);
    const landedIdx = Number(landedIds[0]!.split("-")[1]);
    expect(landedIdx).toBeLessThan(tailIdx - 10);

    // Further upward scrolling from the landed position continues upward without snapping back down.
    await act(async () => {
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 600);
      scroller.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      await flushAsync();
    });
    const nextIds = sim.getVisibleEntryIds();
    expect(nextIds.length).toBeGreaterThan(0);
    expect(Number(nextIds[0]!.split("-")[1])).toBeLessThanOrEqual(landedIdx);

    sim.disconnect();
  });

  it("restores saved reading position instead of snapping back to bottom when remounting the same session", async () => {
    const sessionId = "codex:s-scroll-memory";
    const items = makeConversationItems(60);
    const { session, connection } = createHarness(sessionId, makeView(sessionId, items));

    await act(async () => {
      root.render(<TimelineView key="first" connection={connection} session={session} />);
    });
    const scroller1 = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track1 = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;
    const sim1 = attachLayoutSimulator(scroller1, track1, () => 120);

    await act(async () => {
      fireResizeOn(scroller1);
    });
    await act(async () => {
      await flushAsync();
    });

    // Scroll up into the middle of the conversation and settle there (follow becomes false).
    await act(async () => {
      scroller1.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      scroller1.scrollTop = 1800;
      scroller1.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      await flushAsync();
    });
    const savedVisible = sim1.getVisibleEntryIds();
    expect(savedVisible.length).toBeGreaterThan(0);
    const savedIdx = Number(savedVisible[0]!.split("-")[1]);
    expect(savedIdx).toBeLessThan(35);

    // Unmount (simulate switching to another session) and remount the same session.
    await act(async () => {
      root.render(<div />);
    });
    sim1.disconnect();

    await act(async () => {
      root.render(<TimelineView key="second" connection={connection} session={session} />);
    });
    const scroller2 = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const track2 = container.querySelector<HTMLDivElement>(".ls-timeline-track")!;
    const sim2 = attachLayoutSimulator(scroller2, track2, () => 120);

    await act(async () => {
      fireResizeOn(scroller2);
    });
    await act(async () => {
      await flushAsync();
    });

    const restoredVisible = sim2.getVisibleEntryIds();
    expect(restoredVisible.length).toBeGreaterThan(0);
    const restoredIdx = Number(restoredVisible[0]!.split("-")[1]);
    // Must stay near the saved reading position (not jump to the bottom 50+).
    expect(Math.abs(restoredIdx - savedIdx)).toBeLessThanOrEqual(4);
    expect(container.querySelector(".ls-jump-bottom-btn")).not.toBeNull();

    sim2.disconnect();
  });
});
