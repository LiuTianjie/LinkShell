import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrailingResize, RecentOutput, TERMINAL_RESIZE_SETTLE_MS } from "../src/lib/terminal-stream";

const CLIENT_ROOT = resolve(__dirname, "..");

describe("terminal resize while the keyboard animates", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends only the size the grid settles on", () => {
    vi.useFakeTimers();
    const sent: { cols: number; rows: number }[] = [];
    const resize = createTrailingResize((size) => sent.push(size));
    // The keyboard lifts the terminal frame by frame: rows 40 → 28 in a quarter second.
    for (let rows = 40; rows >= 28; rows--) {
      resize.request({ cols: 80, rows });
      vi.advanceTimersByTime(16);
    }
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(TERMINAL_RESIZE_SETTLE_MS);
    expect(sent).toEqual([{ cols: 80, rows: 28 }]);
  });

  it("sends nothing after cancel (the screen left, or attach sent the size itself)", () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const resize = createTrailingResize(send);
    resize.request({ cols: 100, rows: 30 });
    resize.cancel();
    vi.advanceTimersByTime(TERMINAL_RESIZE_SETTLE_MS * 2);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("recent terminal output", () => {
  it("keeps the last characters across many small chunks", () => {
    const recent = new RecentOutput(10);
    for (const chunk of ["abc", "def", "ghi", "jkl", "mno"]) recent.append(chunk);
    expect(recent.text()).toBe("fghijklmno");
  });

  it("matches slicing the whole stream, whatever the chunk sizes", () => {
    const recent = new RecentOutput(64);
    let whole = "";
    for (let i = 0; i < 2000; i++) {
      const chunk = String.fromCharCode(97 + (i % 26)).repeat((i * 7) % 13);
      recent.append(chunk);
      whole += chunk;
    }
    expect(recent.text()).toBe(whole.slice(-64));
  });

  it("keeps the tail of one chunk longer than the limit", () => {
    const recent = new RecentOutput(4);
    recent.append("0123456789");
    expect(recent.text()).toBe("6789");
    recent.clear();
    expect(recent.text()).toBe("");
  });
});

describe("mobile native terminal scrolling, gesture isolation & cold-attach invariants", () => {
  it("overlaps terminals.attach RPC with native terminal view mount readiness", () => {
    const screenSource = readFileSync(resolve(CLIENT_ROOT, "src/screens/terminal-screen.tsx"), "utf8");
    expect(screenSource).toContain('const attachPromise = link.call("terminals.attach"');
    expect(screenSource.indexOf('link.call("terminals.attach"')).toBeLessThan(
      screenSource.indexOf("await native.endReplay()"),
    );

    const moduleSource = readFileSync(resolve(CLIENT_ROOT, "modules/link-terminal/src/index.tsx"), "utf8");
    expect(moduleSource).toContain("scheduleReadyFallback(48)");
  });

  it("guards iOS UITerminalView touch scroll against slow-drag 0>0 rejection, leading-edge back-swipe theft, and scrollback ring recycling", () => {
    const iosScroll = readFileSync(
      resolve(
        CLIENT_ROOT,
        "modules/link-terminal/ios/vendor/GhosttyTerminal/Platform/UIKit/UITerminalView+Scroll.swift",
      ),
      "utf8",
    );
    expect(iosScroll).toContain("showsVerticalScrollIndicator = true");
    expect(iosScroll).toContain("abs(dy) >= abs(dx)");
    expect(iosScroll).toContain("pan.location(in: terminal).x < 24");
    expect(iosScroll).toContain("indicatorStyle =");

    const iosInteraction = readFileSync(
      resolve(
        CLIENT_ROOT,
        "modules/link-terminal/ios/vendor/GhosttyTerminal/Platform/UIKit/UITerminalView+Interaction.swift",
      ),
      "utf8",
    );
    expect(iosInteraction).toContain("pan.location(in: self).x < 24");
    expect(iosInteraction).toContain("abs(dx) > abs(dy) * 1.25");
  });

  it("enables Android TUI/alternate-screen touch fling inertia, Choreographer immediateRender row sync, and zero-churn keyboard buffer reuse", () => {
    const androidView = readFileSync(
      resolve(
        CLIENT_ROOT,
        "modules/link-terminal/android/src/main/java/expo/modules/linkterminal/GhosttyTerminalView.kt",
      ),
      "utf8",
    );
    expect(androidView).toContain("GhosttyVt.nativeProgramHandlesScroll(handle)");
    expect(androidView).toContain("scrollByPixels(dy, immediateRender = true)");
    expect(androidView).toContain("disallowParentIntercept()");
    expect(androidView).toContain("GhosttyVt.nativeScrollToRow(handle, (anchoredBottomRow - newRows).coerceAtLeast(0L))");
    expect(androidView).toContain("cols <= allocatedCols &&");
    expect(androidView).not.toContain("0xFF4C8DF5");

    const androidJni = readFileSync(
      resolve(CLIENT_ROOT, "modules/link-terminal/android/src/main/cpp/ghostty_jni.cpp"),
      "utf8",
    );
    expect(androidJni).toContain("Java_expo_modules_linkterminal_GhosttyVt_nativeProgramHandlesScroll");
    expect(androidJni).toContain("Java_expo_modules_linkterminal_GhosttyVt_nativeScrollToRow");
    expect(androidJni).toContain("GHOSTTY_TERMINAL_SCREEN_ALTERNATE");
  });
});
