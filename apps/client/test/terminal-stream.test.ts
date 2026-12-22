import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrailingResize, RecentOutput, TERMINAL_RESIZE_SETTLE_MS } from "../src/lib/terminal-stream";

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
