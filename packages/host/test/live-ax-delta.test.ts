import { describe, expect, it } from "vitest";
import type { LiveAxSnapshot } from "@linkshell/wire";
import {
  AxDeltaEncoder,
  axElementCenter,
  axElementMatchesText,
  axRectDistance,
  isSuspiciousEdgeSliver,
  isValidAxBounds,
  normalizeAxId,
} from "../src/live/ax-delta.js";

function makeSnapshot(overrides: Partial<LiveAxSnapshot> = {}): LiveAxSnapshot {
  return {
    seq: 1,
    tsMs: 1000,
    display: { id: "1", w: 1512, h: 982, scale: 2 },
    frontApp: { bundle: "com.apple.dt.Xcode", title: "LinkShell", pid: 42 },
    sparse: false,
    hash: "h1",
    elements: [
      { id: "e1", r: "btn", t: "Run", b: [0.1, 0.05, 0.03, 0.03], ax: ["press"] },
      { id: "e2", r: "input", t: "Filter", v: "old", b: [0.1, 0.9, 0.2, 0.03], ax: ["setValue"] },
      { id: "e3", r: "btn", t: "Stop", b: [0.15, 0.05, 0.03, 0.03], ax: ["press"] },
      { id: "e4", r: "btn", t: "Build", b: [0.2, 0.05, 0.03, 0.03], ax: ["press"] },
      { id: "e5", r: "tab", t: "Console", b: [0.3, 0.9, 0.06, 0.03], ax: ["press"] },
    ],
    ...overrides,
  };
}

describe("AxDeltaEncoder", () => {
  it("normalizes shortened and decorated numeric element IDs", () => {
    expect(normalizeAxId("1")).toBe("e1");
    expect(normalizeAxId("#12")).toBe("e12");
    expect(normalizeAxId("E7")).toBe("e7");
    expect(normalizeAxId("[e9]")).toBe("e9");
    expect(normalizeAxId("id=e3")).toBe("e3");
    expect(normalizeAxId("e7")).toBe("e7");
  });

  it("emits full snapshot, suppresses identical hash while advancing latest seq, then emits compact delta", () => {
    const enc = new AxDeltaEncoder();
    const s1 = enc.encode(makeSnapshot());
    expect(s1.isDelta).toBe(false);
    expect(s1.text).toContain("[AX#1 app=com.apple.dt.Xcode");
    expect(s1.text).toContain('e1 btn "Run"');

    const dup = enc.encode(makeSnapshot({ seq: 2 }));
    expect(dup.unchanged).toBe(true);
    expect(dup.text).toBe("");
    // Even on unchanged hash, latest().seq must advance so ax_click does not send an evicted seq.
    expect(enc.latest()?.seq).toBe(2);

    // findElementAtPoint locates interactive buttons for click_xy guard protection.
    expect(enc.findElementAtPoint(0.11, 0.06)?.id).toBe("e1");
    expect(enc.findElementAtPoint(0.95, 0.95)).toBeUndefined();

    const s3 = enc.encode(
      makeSnapshot({
        seq: 3,
        hash: "h2",
        elements: [
          { id: "e1", r: "btn", t: "Run", b: [0.1, 0.05, 0.03, 0.03], ax: ["press"] },
          { id: "e2", r: "input", t: "Filter", v: "new", b: [0.1, 0.9, 0.2, 0.03], ax: ["setValue"] },
          { id: "e3", r: "btn", t: "Stop", b: [0.15, 0.05, 0.03, 0.03], ax: ["press"] },
          { id: "e4", r: "btn", t: "Build", b: [0.2, 0.05, 0.03, 0.03], ax: ["press"] },
          { id: "e5", r: "tab", t: "Console", b: [0.3, 0.9, 0.06, 0.03], ax: ["press"] },
        ],
      }),
    );
    expect(s3.isDelta).toBe(true);
    expect(s3.text).toContain("[AX_DELTA#3 base=2");
    expect(s3.text).toContain('~e2 val="new"');
    expect(s3.text).not.toContain("Build");
  });

  it("resets to full snapshot when frontApp changes", () => {
    const enc = new AxDeltaEncoder();
    enc.encode(makeSnapshot());
    const next = enc.encode(
      makeSnapshot({
        seq: 2,
        hash: "h9",
        frontApp: { bundle: "com.apple.Safari", title: "Docs", pid: 99 },
      }),
    );
    expect(next.isDelta).toBe(false);
    expect(next.text).toContain("app=com.apple.Safari");
  });

  it("retains distinct snapshot history across idle polls and detects drifted/edge-sliver elements", () => {
    const enc = new AxDeltaEncoder();
    enc.encode(
      makeSnapshot({
        seq: 20,
        hash: "h20",
        elements: [
          { id: "e44", r: "btn", t: "发起新对话", b: [0.11, 0.14, 0.08, 0.04], ax: ["press"] },
          { id: "e10", r: "btn", t: "Google Chrome", b: [0.48, 0.94, 0.04, 0.05], ax: ["press"] },
        ],
      }),
    );

    // 15 idle polls with the same hash must NOT evict snapshot #20 from distinct history.
    for (let seq = 21; seq <= 23; seq++) {
      enc.encode(
        makeSnapshot({
          seq,
          hash: "h20",
          elements: [
            { id: "e44", r: "btn", t: "发起新对话", b: [0.11, 0.14, 0.08, 0.04], ax: ["press"] },
            { id: "e10", r: "btn", t: "Google Chrome", b: [0.48, 0.94, 0.04, 0.05], ax: ["press"] },
          ],
        }),
      );
    }

    // Snapshot #24 reassigns e44 to an unlabeled bottom-edge sliver (real 17:59:38 bug!).
    enc.encode(
      makeSnapshot({
        seq: 24,
        hash: "h24",
        elements: [
          { id: "e44", r: "other", b: [0.19, 0.99, 0.01, 0.01] },
          { id: "e47", r: "btn", t: "发起新对话", b: [0.11, 0.14, 0.08, 0.04], ax: ["press"] },
          { id: "e10", r: "btn", t: "Google Chrome", b: [0.48, 0.94, 0.04, 0.05], ax: ["press"] },
        ],
      }),
    );

    const latestE44 = enc.findElement("e44")!;
    expect(isSuspiciousEdgeSliver(latestE44)).toBe(true);
    // Real Dock icon at bottom of screen is NOT flagged as an edge sliver.
    expect(isSuspiciousEdgeSliver(enc.findElement("e10")!)).toBe(false);
    expect(isValidAxBounds([0, 0, 0, 0])).toBe(false);
    expect(isValidAxBounds([0.11, 0.14, 0.08, 0.04])).toBe(true);
    expect(axElementCenter([0.11, 0.14, 0.08, 0.04])).toEqual([0.15, 0.16]);
    expect(axRectDistance([0.152, 0.158], [0.11, 0.14, 0.08, 0.04])).toBe(0);
    expect(axRectDistance([0.152, 0.158], latestE44.b)).toBeGreaterThan(0.8);
    expect(axElementMatchesText(enc.findElement("e47")!, "发起新对话")).toBe(true);

    // Historical lookup recovers original e44 title near [0.152, 0.158]!
    const hist = enc.findElementInHistory("e44", { near: [0.152, 0.158] });
    expect(hist?.element.t).toBe("发起新对话");

    // Nearby elements exclude the drifted edge sliver and surface the remapped e47!
    const nearby = enc.findNearbyElements([0.152, 0.158]);
    expect(nearby[0]).toMatchObject({ id: "e47", title: "发起新对话" });
  });
});
