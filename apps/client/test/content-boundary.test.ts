import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/observability", () => ({ captureClientError: vi.fn() }));

const { ContentBoundary } = await import("../src/components/content-boundary");

type State = { failed: boolean; failedKey: unknown };

/** Runs React's two static steps the way it does after a child throws. */
function fail(resetKey: unknown): State {
  const caught = { failed: false, failedKey: undefined, ...ContentBoundary.getDerivedStateFromError() } as State;
  return { ...caught, ...ContentBoundary.getDerivedStateFromProps({ resetKey, source: "test", fallback: null, children: null }, caught) };
}

function next(state: State, resetKey: unknown): State {
  return { ...state, ...ContentBoundary.getDerivedStateFromProps({ resetKey, source: "test", fallback: null, children: null }, state) };
}

describe("ContentBoundary", () => {
  it("keeps the fallback while the content it failed on is unchanged", () => {
    const failed = fail("$$\\frac{1}{$$");
    expect(failed.failed).toBe(true);
    expect(next(failed, "$$\\frac{1}{$$").failed).toBe(true);
  });

  it("tries again once the content changes (the next streamed text)", () => {
    const failed = fail("partial");
    expect(next(failed, "partial and more").failed).toBe(false);
  });

  it("stays failed for content without a key", () => {
    const failed = fail(undefined);
    expect(failed.failed).toBe(true);
    expect(next(failed, undefined).failed).toBe(true);
  });

  it("does nothing while nothing failed", () => {
    expect(ContentBoundary.getDerivedStateFromProps({ resetKey: "a", source: "test", fallback: null, children: null }, { failed: false, failedKey: undefined })).toBeNull();
  });
});
