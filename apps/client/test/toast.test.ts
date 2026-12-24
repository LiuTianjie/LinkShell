import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts, dismissToast, showToast, toastStore } from "../src/lib/toast";

describe("mobile toast store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearToasts();
  });

  afterEach(() => {
    clearToasts();
    vi.useRealTimers();
  });

  it("shows toasts, caps visible stack at 2, and auto-dismisses", () => {
    const id1 = showToast({ message: "First" });
    const id2 = showToast({ message: "Second" });
    const id3 = showToast({ message: "Third" });

    expect(toastStore.getState().toasts.map((t) => t.id)).toEqual([id2, id3]);
    expect(toastStore.getState().toasts.some((t) => t.id === id1)).toBe(false);

    vi.advanceTimersByTime(3000);
    expect(toastStore.getState().toasts).toEqual([]);
  });

  it("replaces existing toast with the same id and honors longer action timeout", () => {
    const onUndo = vi.fn();
    showToast({ id: "archive:1", message: "Archived A", action: { label: "Undo", onAction: onUndo } });
    showToast({ id: "archive:1", message: "Archived B", action: { label: "Undo", onAction: onUndo } });

    expect(toastStore.getState().toasts).toHaveLength(1);
    expect(toastStore.getState().toasts[0]?.message).toBe("Archived B");

    vi.advanceTimersByTime(3200);
    expect(toastStore.getState().toasts).toHaveLength(1);

    vi.advanceTimersByTime(2000);
    expect(toastStore.getState().toasts).toHaveLength(0);
  });

  it("supports explicit dismissal", () => {
    const id = showToast({ message: "Dismiss me" });
    dismissToast(id);
    expect(toastStore.getState().toasts).toEqual([]);
  });
});
