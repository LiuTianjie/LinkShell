import { describe, expect, it } from "vitest";
import { previewTargetSession } from "@/lib/preview-target";

const session = (id: string, updatedAt: number, archived = false) => ({ id, updatedAt, archived });

describe("preview's target session", () => {
  it("is the session it was opened from while that one exists", () => {
    const sessions = { a: session("a", 1), b: session("b", 5) };
    expect(previewTargetSession(sessions, "a")).toBe("a");
  });

  it("is otherwise the latest session that isn't archived", () => {
    const sessions = { a: session("a", 1), b: session("b", 9, true), c: session("c", 5) };
    expect(previewTargetSession(sessions)).toBe("c");
    expect(previewTargetSession(sessions, "gone")).toBe("c");
    expect(previewTargetSession({})).toBeUndefined();
  });

  it("answers with the same id when another session updates, so the screen doesn't re-render for it", () => {
    const before = { a: session("a", 9), c: session("c", 5) };
    const after = { ...before, c: { ...before.c, updatedAt: 6 } };
    expect(previewTargetSession(after)).toBe(previewTargetSession(before));
  });
});
