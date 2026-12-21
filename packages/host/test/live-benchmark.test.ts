import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LiveAxSnapshot } from "@linkshell/wire";
import { AxDeltaEncoder } from "../src/live/ax-delta.js";
import {
  buildChromeProfileOpenArgv,
  formatChromeProfileLabel,
  listChromeProfiles,
  resolveChromeProfile,
  type ChromeProfileInfo,
} from "../src/live/chrome-profiles.js";
import { extractMidSpeechFastCommands, matchFastDesktopCommand } from "../src/live/fast-commands.js";
import { LiveActionGuard } from "../src/live/guard.js";
import { LiveMemoryStore } from "../src/live/memory.js";
import { LiveSessionManager, type LiveHelperBridge, type LiveNotifier, type LiveShadowEar } from "../src/live/session.js";
import type { BrainCallbacks, BrainStartOptions, BrainToolResponse, RealtimeBrainAdapter } from "../src/live/adapters/types.js";
import {
  executeLiveTool,
  resolveRelativeCanvasPlacement,
  type CanvasObjectMeta,
  type LiveToolContext,
} from "../src/live/tools.js";

/**
 * LinkShell Dive — Strict Skydive-Parity Benchmark & Regression Suite (85 pts Host + 15 pts Mac Swift = 100 pts).
 *
 * Covers the 4 engineering pillars distilled from OpenAI Skydive / OSWorld 2.1 acceptance criteria plus
 * deterministic replays of every production user failure logged on 2026-12-21:
 *   D1 (20 pts): Coordinate Grounding & Anti-Drift Precision
 *   D2 (25 pts): Spatial Canvas Geometry & Stateful Relative Layout
 *   D3 (20 pts): Chrome Multi-Profile, Native App, Scroll & Terminal Execution
 *   D4 (20 pts): Real-Time Interruption, Steering, Anti-Duplicate & Privacy
 *   D5 (15 pts): Mac Native Swift HiDPI / Multi-Display / Anti-Overlap (LiveModuleTests.swift)
 */

const SAMPLE_PROFILES: ChromeProfileInfo[] = [
  { directory: "Default", name: "山", gaiaName: "灵山", gaiaGivenName: "山" },
  { directory: "Profile 2", name: "Lablue", gaiaName: "Lablue Towles", gaiaGivenName: "Lablue" },
  { directory: "Profile 3", name: "Kiro", gaiaName: "西天", gaiaGivenName: "天" },
  { directory: "Profile 5", name: "SuperGrok" },
];

function makeSnap(seq: number, bundle: string, elements: LiveAxSnapshot["elements"]): LiveAxSnapshot {
  return {
    seq,
    tsMs: Date.now(),
    display: { id: "4", w: 2560, h: 1440, scale: 1 },
    frontApp: { bundle, title: bundle, pid: 100 },
    sparse: false,
    hash: `h-${seq}-${elements.length}`,
    elements,
  };
}

function makeToolCtx(overrides: Partial<LiveToolContext> = {}): LiveToolContext {
  const axDelta = overrides.axDelta ?? new AxDeltaEncoder();
  return {
    mode: () => "copilot",
    epoch: () => 0,
    axDelta,
    guard: new LiveActionGuard(5, "gemini-live", "models/gemini-4-live"),
    execActions: vi.fn(async (actions) => ({
      ok: true,
      epoch: 0,
      completed: actions.length,
      visualChanged: true,
      visualDiff: 8.5,
    })),
    requestRoi: vi.fn(async () => true),
    setOverlay: vi.fn(),
    awaitConfirm: vi.fn(async () => true),
    onActionTranscript: vi.fn(),
    chromeProfilesProvider: () => SAMPLE_PROFILES,
    ...overrides,
  };
}

function rectsOverlap(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  const [ax, ay, aw, ah] = a;
  const [bx, by, bw, bh] = b;
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

describe("Dive Strict Benchmark — D1: Coordinate Grounding & Anti-Drift Precision (20 pts)", () => {
  it("[B1.1 4pts] Chrome profile picker replay: unlabeled e12 ('灵山') 343px left MUST NOT hijack explicit click(x=0.529, y=0.511) ('西天')", async () => {
    const axDelta = new AxDeltaEncoder();
    // Exact snapshot geometry from live-4db12df7d1ce Turn #20/#23:
    // e12 is unlabeled Chrome:other at [0.3805, 0.4285, 0.0289, 0.0514] (center 0.395, 0.454) = "灵山"
    axDelta.encode(
      makeSnap(29, "com.google.Chrome", [
        { id: "e12", r: "other", b: [0.3805, 0.4285, 0.0289, 0.0514] },
      ]),
    );
    const execActions = vi.fn(async () => ({
      ok: true,
      epoch: 0,
      completed: 1,
      clickedPoint: [0.529, 0.511] as [number, number],
      visualChanged: true,
      visualDiff: 6.1,
    }));
    const ctx = makeToolCtx({ axDelta, execActions });

    const res = await executeLiveTool(
      {
        id: "call_b11",
        name: "click",
        args: { x: 0.529, y: 0.511, near: [0.529, 0.511], axId: "e12", say: "选择西天配置开打", done: true },
      },
      ctx,
    );

    expect(res.result.ok).toBe(true);
    expect(execActions).toHaveBeenCalledTimes(1);
    const sentActions = execActions.mock.calls[0]![0];
    // MUST execute direct visual click at (0.529, 0.511), NEVER ax_press(e12)!
    expect(sentActions).toEqual([{ kind: "click", x: 0.529, y: 0.511, button: "left", clicks: 1 }]);
  });

  it("[B1.2 4pts] WeChat Turn #5 replay: missing stale axId=e29 with explicit (x,y) falls back cleanly to visual click instead of failing", async () => {
    const axDelta = new AxDeltaEncoder();
    axDelta.encode(makeSnap(5, "com.tencent.xinWeChat", [{ id: "e1", r: "btn", t: "发送", b: [0.8, 0.9, 0.05, 0.03] }]));
    const execActions = vi.fn(async () => ({ ok: true, epoch: 0, completed: 1, visualChanged: true }));
    const ctx = makeToolCtx({ axDelta, execActions });

    const res = await executeLiveTool(
      {
        id: "call_b12",
        name: "click",
        args: { axId: "e29", x: 0.211, y: 0.678, near: [0.211, 0.678] },
      },
      ctx,
    );

    expect(res.result.ok).toBe(true);
    expect(execActions).toHaveBeenCalledWith(
      [{ kind: "click", x: 0.211, y: 0.678, button: "left", clicks: 1 }],
      0,
      120,
    );
  });

  it("[B1.3 4pts] Gemini 0..1000 grid + swapped near=[y,x] + ellipsis truncation normalize cleanly", async () => {
    const clickText = vi.fn(async () => ({
      ok: true,
      epoch: 0,
      completed: 1,
      matchedBy: "ax" as const,
      matchedText: "订单",
      clickedPoint: [0.379, 0.225] as [number, number],
      visualChanged: true,
    }));
    const ctx = makeToolCtx({ clickText });

    await executeLiveTool({ id: "c1", name: "click", args: { text: "订单...", x: 362, y: 171 } }, ctx);
    expect(clickText).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ text: "订单", near: [0.362, 0.171] }),
    );

    await executeLiveTool(
      { id: "c2", name: "click", args: { text: "电表整改..", x: 0.21, y: 0.68, near: [0.68, 0.21] } },
      ctx,
    );
    expect(clickText).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ text: "电表整改", near: [0.21, 0.68] }),
    );
  });

  it("[B1.4 4pts] Pure axId + near (without explicit x/y) still enforces tight 0.055 drift guard and returns nearbyElements", async () => {
    const axDelta = new AxDeltaEncoder();
    axDelta.encode(
      makeSnap(10, "com.apple.mail", [
        { id: "e44", r: "btn", t: "垃圾邮件", b: [0.30, 0.10, 0.04, 0.03] },
        { id: "e45", r: "btn", t: "删除", b: [0.49, 0.49, 0.03, 0.03] },
      ]),
    );
    const execActions = vi.fn();
    const ctx = makeToolCtx({ axDelta, execActions });

    const res = await executeLiveTool({ id: "c_drift", name: "ax_click", args: { id: "e44", near: [0.5, 0.5] } }, ctx);
    expect(res.result.ok).toBe(false);
    expect(res.result.abortedReason).toBe("ax_drifted");
    expect(execActions).not.toHaveBeenCalled();
    expect(Array.isArray(res.result.nearbyElements)).toBe(true);
    expect((res.result.nearbyElements as Array<{ id: string }>)[0]?.id).toBe("e45");
  });

  it("[B1.5 4pts] Semantic safety guard blocks Confirm-vs-Cancel & Input-vs-NonInput mismatches", async () => {
    const axDelta = new AxDeltaEncoder();
    axDelta.encode(
      makeSnap(12, "com.tencent.xinWeChat", [
        { id: "e2", r: "btn", t: "取消", b: [0.40, 0.55, 0.06, 0.03] },
        { id: "e3", r: "btn", t: "确定", b: [0.52, 0.55, 0.06, 0.03] },
        { id: "e9", r: "btn", t: "置顶聊天", b: [0.20, 0.30, 0.08, 0.03] },
        { id: "e10", r: "textarea", t: "输入框", b: [0.35, 0.80, 0.40, 0.12] },
      ]),
    );
    const clickText = vi.fn(async () => ({ ok: true, epoch: 0, completed: 1, matchedText: "确定" }));
    const ctx = makeToolCtx({ axDelta, clickText });

    const confirmRes = await executeLiveTool({ id: "c_cfm", name: "click", args: { axId: "e2", say: "已确认删除" } }, ctx);
    expect(confirmRes.result.ok).toBe(true);
    expect(clickText).toHaveBeenCalledWith(expect.objectContaining({ text: "确定" }));

    const inputRes = await executeLiveTool({ id: "c_inp", name: "click", args: { axId: "e9", say: "聚焦输入框" } }, ctx);
    expect(inputRes.result.ok).toBe(false);
    expect(inputRes.result.abortedReason).toBe("ax_mismatch");
    expect((inputRes.result.inputCandidates as Array<{ id: string }>)[0]?.id).toBe("e10");
  });
});

describe("Dive Strict Benchmark — D2: Spatial Canvas Geometry & Relative Layout (25 pts)", () => {
  const weatherAtBottomRight: CanvasObjectMeta = {
    id: "svg_weather",
    kind: "svg",
    title: "三亚今日天气",
    anchor: "bottom-right",
    rect: [0.73, 0.66, 0.24, 0.28],
  };
  const outfitAtTopCenter: CanvasObjectMeta = {
    id: "svg_outfit",
    kind: "svg",
    title: "三亚穿衣建议",
    anchor: "top-center",
    rect: [0.38, 0.05, 0.24, 0.28],
  };

  it("[B2.1 5pts] Sanya Turn #11 replay: move('三亚穿衣建议', above='三亚今日天气') aligns strictly directly above bottom-right", async () => {
    const sentPayloads: Record<string, unknown>[] = [];
    const ctx = makeToolCtx({
      listCanvasObjects: () => [weatherAtBottomRight, outfitAtTopCenter],
      sendCanvas: vi.fn(async (payload) => {
        sentPayloads.push(payload);
        return { ok: true, id: String(payload.id), moved: true, rect: payload.rect as [number, number, number, number] };
      }),
    });

    const res = await executeLiveTool(
      { id: "c_above", name: "canvas", args: { action: "move", target: "三亚穿衣建议", above: "三亚今日天气" } },
      ctx,
    );
    expect(res.result.ok).toBe(true);
    const movedRect = sentPayloads[0]!.rect as [number, number, number, number];
    // Strictly horizontally aligned with weather (x === 0.73), strictly above weather (y + h < 0.66), zero overlap!
    expect(Math.abs(movedRect[0] - weatherAtBottomRight.rect![0])).toBeLessThan(0.001);
    expect(movedRect[1] + movedRect[3]).toBeLessThan(weatherAtBottomRight.rect![1]);
    expect(rectsOverlap(movedRect, weatherAtBottomRight.rect!)).toBe(false);
    expect(sentPayloads[0]!.anchor).toBeUndefined();
  });

  it("[B2.2 5pts] Exact Turn #11/#15 forgiveness: below='svg_weather' + anchor='above' STILL places strictly above weather", async () => {
    const sentPayloads: Record<string, unknown>[] = [];
    const ctx = makeToolCtx({
      listCanvasObjects: () => [weatherAtBottomRight, outfitAtTopCenter],
      sendCanvas: vi.fn(async (payload) => {
        sentPayloads.push(payload);
        return { ok: true, id: String(payload.id), moved: true, rect: payload.rect as [number, number, number, number] };
      }),
    });

    const res = await executeLiveTool(
      {
        id: "c_forgive",
        name: "canvas",
        args: { action: "move", target: "三亚穿衣建议", below: "svg_weather", anchor: "above" },
      },
      ctx,
    );
    expect(res.result.ok).toBe(true);
    const movedRect = sentPayloads[0]!.rect as [number, number, number, number];
    expect(movedRect[0]).toBeCloseTo(0.73, 3);
    expect(movedRect[1]).toBeCloseTo(0.355, 3);
    expect(rectsOverlap(movedRect, weatherAtBottomRight.rect!)).toBe(false);
  });

  it("[B2.3 5pts] All 4 relative directions (above, below, leftOf, rightOf) satisfy strict alignment & zero overlap", () => {
    const centerRef: CanvasObjectMeta = {
      id: "svg_center",
      kind: "svg",
      title: "中心图",
      rect: [0.38, 0.36, 0.24, 0.28],
    };
    const mover: CanvasObjectMeta = {
      id: "svg_mover",
      kind: "svg",
      title: "配图",
      rect: [0.03, 0.05, 0.20, 0.22],
    };
    const above = resolveRelativeCanvasPlacement({ above: "中心图" }, [centerRef, mover], mover, false)!;
    const below = resolveRelativeCanvasPlacement({ below: "中心图" }, [centerRef, mover], mover, false)!;
    const left = resolveRelativeCanvasPlacement({ leftOf: "中心图" }, [centerRef, mover], mover, false)!;
    const right = resolveRelativeCanvasPlacement({ rightOf: "中心图" }, [centerRef, mover], mover, false)!;

    // Horizontally centered with centerRef (midX = 0.50)
    expect(above.x).toBeCloseTo(0.5, 3);
    expect(above.rect[1] + above.rect[3]).toBeLessThan(centerRef.rect![1]);
    expect(rectsOverlap(above.rect, centerRef.rect!)).toBe(false);

    expect(below.x).toBeCloseTo(0.5, 3);
    expect(below.rect[1]).toBeGreaterThan(centerRef.rect![1] + centerRef.rect![3]);
    expect(rectsOverlap(below.rect, centerRef.rect!)).toBe(false);

    // Vertically centered with centerRef (midY = 0.50)
    expect(left.y).toBeCloseTo(0.5, 3);
    expect(left.rect[0] + left.rect[2]).toBeLessThan(centerRef.rect![0]);
    expect(rectsOverlap(left.rect, centerRef.rect!)).toBe(false);

    expect(right.y).toBeCloseTo(0.5, 3);
    expect(right.rect[0]).toBeGreaterThan(centerRef.rect![0] + centerRef.rect![2]);
    expect(rectsOverlap(right.rect, centerRef.rect!)).toBe(false);
  });

  it("[B2.4 5pts] Live rect synchronization across move: moving Weather to bottom-right immediately updates session registry", async () => {
    const objects = new Map<string, CanvasObjectMeta>();
    const sendCanvas = vi.fn(async (payload: Record<string, unknown>) => {
      const action = String(payload.action);
      const id = String(payload.id ?? "svg_1");
      // Simulate even an older helper omitting `rect` on `move`: host MUST still sync from payload.rect!
      const prev = objects.get(id);
      const rect = (payload.rect as [number, number, number, number] | undefined) ?? prev?.rect;
      objects.set(id, {
        id,
        kind: "svg",
        title: (payload.title as string) ?? prev?.title,
        anchor: (payload.anchor as string) ?? undefined,
        rect,
      });
      return { ok: true, id, kind: "svg", ...(action === "svg" && rect ? { rect } : {}) };
    });
    const ctx = makeToolCtx({
      sendCanvas,
      listCanvasObjects: () => [...objects.values()],
      svgGenerator: async () => '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="200" fill="#fbbf24"/></svg>',
    });

    await executeLiveTool(
      { id: "t1", name: "canvas", args: { action: "svg", id: "svg_w", title: "三亚天气", anchor: "top-center", prompt: "太阳" } },
      ctx,
    );
    await executeLiveTool(
      { id: "t2", name: "canvas", args: { action: "move", target: "三亚天气", anchor: "bottom-right" } },
      ctx,
    );
    await executeLiveTool(
      { id: "t3", name: "canvas", args: { action: "svg", id: "svg_c", title: "穿衣建议", above: "三亚天气", prompt: "T恤" } },
      ctx,
    );

    const wRect = objects.get("svg_w")!.rect!;
    const cRect = objects.get("svg_c")!.rect!;
    expect(wRect[0]).toBeCloseTo(0.73, 2);
    expect(wRect[1]).toBeCloseTo(0.66, 2);
    expect(cRect[0]).toBeCloseTo(0.73, 2);
    expect(cRect[1] + cRect[3]).toBeLessThan(wRect[1]);
    expect(rectsOverlap(wRect, cRect)).toBe(false);
  });

  it("[B2.5 5pts] Default SVG avoids full-screen [0,0,1,1]; unknown move target refuses to move wrong object; prose patch_svg uses AI patch", async () => {
    const sent: Record<string, unknown>[] = [];
    const svgGen = vi.fn(async (req) =>
      req.mode === "patch"
        ? '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="220" fill="#60a5fa"/></svg>'
        : '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="220" fill="#ffffff"/></svg>',
    );
    const ctx = makeToolCtx({
      listCanvasObjects: () => [weatherAtBottomRight, outfitAtTopCenter],
      svgGenerator: svgGen,
      sendCanvas: vi.fn(async (payload) => {
        sent.push(payload);
        if (payload.action === "get_svg") {
          return {
            ok: true,
            id: "svg_weather",
            rawSvg: '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="200" fill="#fff"/></svg>',
            rect: weatherAtBottomRight.rect,
          };
        }
        return { ok: true, id: String(payload.id ?? "svg_new"), rect: payload.rect as [number, number, number, number] };
      }),
    });

    // 1) Default SVG without anchor/rect MUST NOT span full-screen [0,0,1,1]
    await executeLiveTool({ id: "c_def", name: "canvas", args: { action: "svg", prompt: "小猫" } }, ctx);
    const defRect = sent[0]!.rect as [number, number, number, number];
    expect(defRect[2]).toBeLessThan(0.5);
    expect(defRect[3]).toBeLessThan(0.5);

    // 2) Unknown target with 2 existing objects refuses to move wrong object
    const badMove = await executeLiveTool(
      { id: "c_bad", name: "canvas", args: { action: "move", target: "不存在的比分牌", anchor: "top-left" } },
      ctx,
    );
    expect(badMove.result.ok).toBe(false);

    // 3) Prose `find`/`replace` + `prompt` in `patch_svg` routes straight to AI patch mode
    const patchRes = await executeLiveTool(
      {
        id: "c_patch",
        name: "canvas",
        args: { action: "patch_svg", id: "svg_weather", find: "颜色", replace: "蓝色", prompt: "把太阳改成蓝色" },
      },
      ctx,
    );
    expect(patchRes.result.ok).toBe(true);
    expect(svgGen).toHaveBeenCalledWith(expect.objectContaining({ mode: "patch", prompt: "把太阳改成蓝色" }));
  });
});

describe("Dive Strict Benchmark — D3: Chrome Multi-Profile, Scroll & Native Execution (20 pts)", () => {
  it("[B3.1 4pts] Chrome multi-profile launch: '西天' resolves Profile 3 (NEVER '灵山'/Default) & rejects unknown profile with availableProfiles", async () => {
    const openCalls: string[][] = [];
    const ctx = makeToolCtx({
      openRunner: async (argv) => {
        openCalls.push(argv);
      },
      manageWindow: vi.fn(async () => ({ ok: true, onActiveDisplay: true })),
    });

    const okRes = await executeLiveTool(
      { id: "c_p1", name: "window", args: { action: "open", app: "Google Chrome", profile: "西天" } },
      ctx,
    );
    expect(okRes.result.ok).toBe(true);
    expect(okRes.result.profileDirectory).toBe("Profile 3");
    expect(openCalls[0]).toEqual(buildChromeProfileOpenArgv("Profile 3"));

    const missRes = await executeLiveTool(
      { id: "c_p2", name: "window", args: { action: "open", app: "Google Chrome", profile: "不存在的火星账号" } },
      ctx,
    );
    expect(missRes.result.ok).toBe(false);
    expect(missRes.result.availableProfiles).toContain("Kiro(西天)");
    expect(missRes.result.availableProfiles).toContain("山(灵山)");
    expect(openCalls).toHaveLength(1);
  });

  it("[B3.2 4pts] Chrome profile + URL launch & privacy-safe Local State parser (zero emails exposed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linkshell-chrome-bench-"));
    try {
      const statePath = join(dir, "Local State");
      writeFileSync(
        statePath,
        JSON.stringify({
          profile: {
            info_cache: {
              Default: { name: "山", gaia_name: "灵山", user_name: "secret1@example.com" },
              "Profile 3": { name: "Kiro", gaia_name: "西天", user_name: "secret2@example.com" },
              "Profile 9": { name: "leak@example.com", gaia_name: "safeName" },
            },
          },
        }),
      );
      const parsed = listChromeProfiles(statePath);
      expect(parsed.map(formatChromeProfileLabel).join(",")).not.toContain("@");
      expect(resolveChromeProfile("西天那个资料", parsed)?.directory).toBe("Profile 3");
      expect(resolveChromeProfile("Kiro", parsed)?.directory).toBe("Profile 3");
      expect(resolveChromeProfile("灵山", parsed)?.directory).toBe("Default");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const openCalls: string[][] = [];
    const ctx = makeToolCtx({
      openRunner: async (argv) => {
        openCalls.push(argv);
      },
      manageWindow: vi.fn(async () => ({ ok: true, onActiveDisplay: true })),
    });
    const res = await executeLiveTool(
      {
        id: "c_url",
        name: "browser",
        args: { action: "open_url", browser: "chrome", profile: "西天", url: "https://itool.tech/admin" },
      },
      ctx,
    );
    expect(res.result.ok).toBe(true);
    expect(openCalls[0]).toEqual([
      "-na",
      "Google Chrome",
      "--args",
      "--profile-directory=Profile 3",
      "https://itool.tech/admin",
    ]);
  });

  it("[B3.3 4pts] Atomic close_other_tabs with openBlankFirst=true keeps fresh blank tab", async () => {
    const browserRunner = vi.fn(async (params) => ({
      ok: true,
      action: params.action,
      browser: "chrome" as const,
      closedCount: 5,
      remainingInWindow: 1,
      keptTab: { title: "新标签页", url: "chrome://newtab" },
    }));
    const ctx = makeToolCtx({ browserRunner });
    const res = await executeLiveTool(
      { id: "c_tabs", name: "browser", args: { action: "close_other_tabs", browser: "chrome", openBlankFirst: true } },
      ctx,
    );
    expect(res.result.ok).toBe(true);
    expect(browserRunner).toHaveBeenCalledWith(expect.objectContaining({ action: "close_other_tabs", openBlankFirst: true }));
  });

  it("[B3.4 4pts] Deterministic scroll direction & panel coordinates (WeChat chat list replay)", async () => {
    const execActions = vi.fn(async () => ({ ok: true, epoch: 0, completed: 1, visualChanged: true, visualDiff: 14.2 }));
    const ctx = makeToolCtx({ execActions });

    await executeLiveTool(
      { id: "s1", name: "pointer_action", args: { kind: "scroll", x: 0.18, y: 0.45, direction: "down" } },
      ctx,
    );
    await executeLiveTool(
      { id: "s2", name: "pointer_action", args: { kind: "scroll", from: [0.18, 0.45], direction: "up", amount: 600 } },
      ctx,
    );
    expect(execActions).toHaveBeenNthCalledWith(1, [{ kind: "scroll", x: 0.18, y: 0.45, dx: 0, dy: -480 }], 0, 120);
    expect(execActions).toHaveBeenNthCalledWith(2, [{ kind: "scroll", x: 0.18, y: 0.45, dx: 0, dy: 600 }], 0, 120);
  });

  it("[B3.5 4pts] Visible terminal execution + GUI osascript popup blocker", async () => {
    const axDelta = new AxDeltaEncoder();
    axDelta.encode(makeSnap(1, "com.mitchellh.ghostty", []));
    const execActions = vi.fn(async () => ({ ok: true, epoch: 0, completed: 2, visualChanged: true }));
    const ctx = makeToolCtx({ axDelta, execActions });

    const termRes = await executeLiveTool(
      { id: "sh1", name: "shell", args: { mode: "terminal", command: "cat ~/.zprofile" } },
      ctx,
    );
    expect(termRes.result.ok).toBe(true);
    expect(execActions).toHaveBeenCalledWith(
      [{ kind: "type", text: "cat ~/.zprofile" }, { kind: "key", key: "Return" }],
      0,
      150,
    );

    const osaRes = await executeLiveTool(
      { id: "sh2", name: "shell", args: { mode: "background", command: `osascript -e 'tell application "System Events" to click'` } },
      ctx,
    );
    expect(osaRes.result.ok).toBe(false);
    expect(osaRes.result.abortedReason).toBe("use_native_tool");
  });
});

describe("Dive Strict Benchmark — D4: Interruption, Steering, Anti-Duplicate & Privacy (20 pts)", () => {
  function makeMockHarness() {
    let adapterCb!: BrainCallbacks;
    let shadowCb!: { onReady?: () => void; onInterimTranscript: (t: string) => void; onFinalTranscript: (t: string) => void };
    const toolResponses: BrainToolResponse[][] = [];
    const sentToHelper: Record<string, unknown>[] = [];
    const openCalls: string[][] = [];

    const adapter: RealtimeBrainAdapter = {
      provider: "gemini-live",
      model: "models/gemini-4-live",
      inputSampleRate: 16000,
      outputSampleRate: 24000,
      supportsNonBlockingTools: true,
      async connect(_opts: BrainStartOptions, cb: BrainCallbacks) {
        adapterCb = cb;
        cb.onReady();
      },
      sendAudio: vi.fn(),
      sendAudioStreamEnd: vi.fn(),
      sendVideoFrame: vi.fn(),
      sendAxContext: vi.fn(),
      sendSteerText: vi.fn(),
      sendToolResponses: vi.fn((r) => {
        toolResponses.push(r);
      }),
      cancelResponse: vi.fn(),
      close: vi.fn(),
    };

    const shadowEar: LiveShadowEar = {
      isReady: true,
      async connect(_opts, cb) {
        shadowCb = cb;
        cb.onReady?.();
      },
      sendAudio: vi.fn(),
      sendAudioStreamEnd: vi.fn(),
      close: vi.fn(),
    };

    const helper: LiveHelperBridge = {
      supported: () => true,
      access: async () => ({ recording: true, trusted: true }),
      openLive: vi.fn(async () => {}),
      sendLive: vi.fn((_id, msg) => {
        sentToHelper.push(msg);
      }),
      closeLive: vi.fn(),
    };

    const notifier: LiveNotifier = {
      state: vi.fn(),
      overlay: vi.fn(),
      transcript: vi.fn(),
      confirmRequired: vi.fn(),
      usage: vi.fn(),
      audioOut: vi.fn(),
      audioFlush: vi.fn(),
    };

    const home = mkdtempSync(join(tmpdir(), "linkshell-bench-sess-"));
    const mgr = new LiveSessionManager({
      home,
      helper,
      notifier,
      createAdapter: () => adapter,
      createShadowEar: () => shadowEar,
      openRunner: async (argv) => {
        openCalls.push(argv);
      },
      startupWorkspaceWaitMs: 0,
      postActionFrameWaitMs: 0,
      env: () => ({ GEMINI_API_KEY: "test-key" }),
    });

    return {
      mgr,
      home,
      openCalls,
      sentToHelper,
      toolResponses,
      getAdapterCb: () => adapterCb,
      getShadowCb: () => shadowCb,
      cleanup: async () => {
        await mgr.stop();
        rmSync(home, { recursive: true, force: true });
      },
    };
  }

  it("[B4.1 4pts] fastCmd ping-pong fix: interleaved shadowEar & Gemini transcripts execute open_app:chrome ONCE, never 6x", async () => {
    const h = makeMockHarness();
    try {
      await h.mgr.start({ mode: "copilot" });
      // Replicate live-4db12df7d1ce Turn #12/#13 interleaving between shadowEar and Gemini transcript:
      h.getShadowCb().onInterimTranscript("然后再打开 Chrome，然后帮我看");
      h.getShadowCb().onInterimTranscript("然后再打开 Chrome，然后帮我看一下");
      h.getAdapterCb().onTranscript("user", "然后再打开 Chrome，然后帮我看一下。", true);
      h.getShadowCb().onFinalTranscript("然后再打开 Chrome，然后帮我看一下 itool.tech");
      await new Promise((r) => setTimeout(r, 40));

      expect(h.openCalls.length).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it("[B4.2 4pts] Profile-qualified utterance MUST NOT trigger speculative fastCmd open_app (prevents default '灵山' hijack)", () => {
    const matched = new Set<string>();
    expect(matchFastDesktopCommand("用西天那个资料打开 Chrome")).toBeUndefined();
    expect(matchFastDesktopCommand("打开 Chrome 西天账号")).toBeUndefined();
    expect(extractMidSpeechFastCommands("用西天那个资料打开 Chrome，然后看订单", matched, { includeTrailing: true })).toEqual([]);
    // Unqualified Chrome open still works at <20ms!
    expect(matchFastDesktopCommand("打开 Chrome")?.dedupKey).toBe("open_app:google chrome");
  });

  it("[B4.3 4pts] Same-utterance delayed transcript does NOT bump steeringRev, while a genuinely different interruption DOES", async () => {
    const h = makeMockHarness();
    let resolveClick!: (msg: Record<string, unknown>) => void;
    let onHelperEvent!: (msg: Record<string, unknown>) => void;
    const helper: LiveHelperBridge = {
      supported: () => true,
      access: async () => ({ recording: true, trusted: true }),
      openLive: vi.fn(async (_id, _p, cb) => {
        onHelperEvent = cb;
      }),
      sendLive: vi.fn((_id, msg) => {
        h.sentToHelper.push(msg);
        if (msg.t === "live.exec") {
          resolveClick = (res) => onHelperEvent({ t: "live.exec.result", reqId: msg.reqId, ...res });
        }
      }),
      closeLive: vi.fn(),
    };
    const home2 = mkdtempSync(join(tmpdir(), "linkshell-bench-steer-"));
    const mgr2 = new LiveSessionManager({
      home: home2,
      helper,
      notifier: {
        state: vi.fn(),
        overlay: vi.fn(),
        transcript: vi.fn(),
        confirmRequired: vi.fn(),
        usage: vi.fn(),
        audioOut: vi.fn(),
        audioFlush: vi.fn(),
      },
      createAdapter: () => ({
        provider: "gemini-live",
        model: "models/gemini-4-live",
        inputSampleRate: 16000,
        outputSampleRate: 24000,
        supportsNonBlockingTools: true,
        async connect(_opts, cb) {
          h.sentToHelper.length = 0;
          (mgr2 as unknown as { __cb: BrainCallbacks }).__cb = cb;
          cb.onReady();
        },
        sendAudio: vi.fn(),
        sendAudioStreamEnd: vi.fn(),
        sendVideoFrame: vi.fn(),
        sendAxContext: vi.fn(),
        sendSteerText: vi.fn(),
        sendToolResponses: vi.fn(),
        cancelResponse: vi.fn(),
        close: vi.fn(),
      }),
      startupWorkspaceWaitMs: 0,
      postActionFrameWaitMs: 0,
      env: () => ({ GEMINI_API_KEY: "test-key" }),
    });
    try {
      await mgr2.start({ mode: "copilot" });
      const cb = (mgr2 as unknown as { __cb: BrainCallbacks }).__cb;
      cb.onTranscript("user", "帮我点一下左边菜单", true);
      cb.onToolCalls([{ id: "tc1", name: "click", args: { x: 0.2, y: 0.3 } }]);
      await new Promise((r) => setTimeout(r, 15));

      // Same-utterance delayed replay MUST NOT send `live.steering`:
      cb.onTranscript("user", "帮我点一下左边菜单。", true);
      expect(h.sentToHelper.filter((m) => m.t === "live.steering")).toHaveLength(0);

      // Genuinely different mid-flight redirect MUST bump `steeringRev` immediately:
      cb.onTranscript("user", "算了不要点左边，点右边那个按钮", true);
      expect(h.sentToHelper.filter((m) => m.t === "live.steering")).toHaveLength(1);

      resolveClick?.({ ok: true, epoch: 0, completed: 1 });
    } finally {
      await mgr2.stop();
      await h.cleanup();
      rmSync(home2, { recursive: true, force: true });
    }
  });

  it("[B4.4 4pts] Duplicate type_text(submit=true) guard blocks double submission in the same turn", async () => {
    let submitted = false;
    const execActions = vi.fn(async () => ({ ok: true, epoch: 0, completed: 2, visualChanged: true }));
    const ctx = makeToolCtx({
      execActions,
      checkDuplicateSubmitType: () => submitted,
      recordSubmittedType: () => {
        submitted = true;
      },
    });

    const first = await executeLiveTool({ id: "t1", name: "type_text", args: { text: "测试消息", submit: true } }, ctx);
    const second = await executeLiveTool({ id: "t2", name: "type_text", args: { text: "测试消息", submit: true } }, ctx);
    expect(first.result.ok).toBe(true);
    expect(second.result.ok).toBe(true);
    expect(second.result.alreadySubmitted).toBe(true);
    expect(execActions).toHaveBeenCalledTimes(1);
  });

  it("[B4.5 4pts] L2 memory context injects Chrome profile labels cleanly while filtering out emails/secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "linkshell-bench-mem-"));
    try {
      const store = new LiveMemoryStore({ home: dir });
      const promptCtx = store.getPromptContext({
        frontApp: "Google Chrome",
        chromeProfiles: ["山(灵山)", "Kiro(西天)", "leak@example.com", "sk-1234567890abcdefghijklmnop"],
      });
      expect(promptCtx).toContain("Chrome 资料: 山(灵山)、Kiro(西天)");
      expect(promptCtx).not.toContain("leak@example.com");
      expect(promptCtx).not.toContain("sk-1234567890");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── D6: In-app execution, input targeting & exact grounding (Calculator replay, live-976e19139936) ──

/** Calculator 230×408 window at (300,203) on a 2560×1440 display, exactly as macOS AX reports it. */
function calculatorSnapshot(seq = 3): LiveAxSnapshot {
  const W = 2560;
  const H = 1440;
  const r = (x: number, y: number, w: number, h: number): [number, number, number, number] => [x / W, y / H, w / W, h / H];
  const key = (id: string, t: string, x: number, y: number) => ({ id, r: "btn", t, b: r(x, y, 48, 48), ax: ["press"] });
  return {
    seq,
    tsMs: Date.now(),
    display: { id: "4", w: W, h: H, scale: 1 },
    frontApp: { bundle: "com.apple.calculator", title: "计算器", pid: 321 },
    windowRect: r(300, 203, 230, 408),
    sparse: false,
    hash: `calc-${seq}`,
    elements: [
      { id: "e1", r: "text", v: "\u200e12\u200e×\u200e3", b: r(472, 262, 48, 26) },
      { id: "e2", r: "text", v: "\u200e36", b: r(482, 292, 38, 36) },
      key("e3", "删除", 310, 336),
      key("e4", "全部清除", 364, 336),
      key("e5", "百分比", 418, 336),
      key("e6", "除", 472, 336),
      key("e7", "7", 310, 390),
      key("e8", "8", 364, 390),
      key("e9", "9", 418, 390),
      key("e10", "乘", 472, 390),
      key("e11", "等于", 472, 552),
    ],
  };
}

describe("Dive Strict Benchmark — D6: In-App Execution, Input Targeting & Exact Grounding", () => {
  it("[B6.1] ui digest hands the model exact keypad labels + 0–1000 centres and the display readouts", async () => {
    const { buildUiDigest } = await import("../src/live/ui-digest.js");
    const ui = buildUiDigest(calculatorSnapshot())!;
    expect(ui.app).toBe("计算器");
    expect(ui.window).toEqual([117, 141, 90, 283]);
    // Reading order: top row first, left to right.
    expect(ui.controls.slice(0, 4)).toEqual(["删除@130,250", "全部清除@152,250", "百分比@173,250", "除@194,250"]);
    expect(ui.controls).toContain("7@130,288");
    expect(ui.controls).toContain("等于@194,400");
    expect(ui.readouts).toEqual(["12×3", "36"]);
  });

  it("[B6.2] a near-miss click on another app's background is undone, reported as missedTarget, and returns the real controls", async () => {
    const axDelta = new AxDeltaEncoder();
    axDelta.encode(calculatorSnapshot());
    const manageWindow = vi.fn(async () => ({ ok: true, action: "focus", app: "计算器" }));
    const execActions = vi.fn(async (actions: Array<{ kind: string }>) =>
      actions[0]!.kind === "wait"
        ? { ok: true, epoch: 0, completed: 1, postAx: calculatorSnapshot(4) }
        : {
            ok: true,
            epoch: 0,
            completed: 1,
            visualChanged: false,
            clickedPoint: [0.254, 0.409] as [number, number],
            hitElement: { app: "Antigravity", role: "other", bounds: [0.1395, 0.0486, 0.8574, 0.8354] as [number, number, number, number], bundle: "com.google.antigravity" },
          },
    );
    const ctx = makeToolCtx({ axDelta, execActions: execActions as never, manageWindow: manageWindow as never });
    // The exact production call: the model aimed at Calculator but was ~0.05 to the right.
    const res = await executeLiveTool({ id: "c1", name: "click", args: { x: 254, y: 409 } }, ctx);
    expect(res.result.ok).toBe(false);
    expect(res.result.missedTarget).toBe(true);
    expect(manageWindow).toHaveBeenCalledWith("focus", "计算器", "com.apple.calculator");
    expect((res.result.ui as { controls: string[] }).controls).toContain("全部清除@152,250");
    expect(res.scheduling).toBe("WHEN_IDLE");
  });

  it("[B6.3] clicking deep inside another app's window is a deliberate switch, not a miss", async () => {
    const axDelta = new AxDeltaEncoder();
    axDelta.encode(calculatorSnapshot());
    const manageWindow = vi.fn(async () => ({ ok: true, action: "focus" }));
    const execActions = vi.fn(async () => ({
      ok: true,
      epoch: 0,
      completed: 1,
      visualChanged: true,
      hitElement: { app: "Ghostty", role: "other", bounds: [0.5, 0.1, 0.45, 0.8] as [number, number, number, number], bundle: "com.mitchellh.ghostty" },
    }));
    const ctx = makeToolCtx({ axDelta, execActions: execActions as never, manageWindow: manageWindow as never });
    const res = await executeLiveTool({ id: "c2", name: "click", args: { x: 760, y: 500 } }, ctx);
    expect(res.result.ok).toBe(true);
    expect(res.result.missedTarget).toBeUndefined();
    expect(manageWindow).not.toHaveBeenCalled();
  });

  it("[B6.4] type_text follows the app the model opened: focus moves back to Calculator before keystrokes", async () => {
    const axDelta = new AxDeltaEncoder();
    const antigravity = { ...calculatorSnapshot(5), frontApp: { bundle: "com.google.antigravity", title: "Antigravity", pid: 9 }, windowRect: undefined, elements: [] };
    axDelta.encode(antigravity);
    let front: LiveAxSnapshot = antigravity;
    const order: string[] = [];
    const manageWindow = vi.fn(async (action: string, app?: string) => {
      order.push(`window:${action}:${app}`);
      front = calculatorSnapshot(6);
      return { ok: true, action, app };
    });
    const execActions = vi.fn(async (actions: Array<{ kind: string; text?: string }>) => {
      if (actions[0]!.kind === "wait") return { ok: true, epoch: 0, completed: 1, postAx: front };
      order.push(`exec:${actions.map((a) => a.kind).join("+")}`);
      return { ok: true, epoch: 0, completed: actions.length, postAx: calculatorSnapshot(7) };
    });
    const ctx = makeToolCtx({
      axDelta,
      execActions: execActions as never,
      manageWindow: manageWindow as never,
      focusIntent: () => ({ app: "计算器", bundleId: "com.apple.calculator" }),
    });
    const res = await executeLiveTool({ id: "t1", name: "type_text", args: { text: "267*656=" } }, ctx);
    expect(order).toEqual(["window:focus:计算器", "exec:type"]);
    expect(res.result).toMatchObject({ ok: true, refocusedApp: "计算器", typedInto: "计算器" });
  });

  it("[B6.5] explicit app= on press_key brings that app forward; no app and no intent leaves focus alone", async () => {
    const axDelta = new AxDeltaEncoder();
    const finder = { ...calculatorSnapshot(8), frontApp: { bundle: "com.apple.finder", title: "访达", pid: 2 }, elements: [] };
    axDelta.encode(finder);
    const manageWindow = vi.fn(async () => ({ ok: true, action: "focus" }));
    const execActions = vi.fn(async (actions: Array<{ kind: string }>) =>
      actions[0]!.kind === "wait" ? { ok: true, epoch: 0, completed: 1, postAx: finder } : { ok: true, epoch: 0, completed: 1 },
    );
    const ctx = makeToolCtx({
      axDelta,
      execActions: execActions as never,
      manageWindow: manageWindow as never,
      installedAppsProvider: () => ["Calculator"],
    });
    await executeLiveTool({ id: "k0", name: "press_key", args: { key: "Escape" } }, ctx);
    expect(manageWindow).not.toHaveBeenCalled();
    await executeLiveTool({ id: "k1", name: "press_key", args: { key: "Escape", app: "Calculator" } }, ctx);
    expect(manageWindow).toHaveBeenCalledWith("focus", "Calculator", undefined);
  });

  it("[B6.7] click(app=计算器) when Calculator is not running launches it; if it never comes up, nothing is clicked elsewhere", async () => {
    const axDelta = new AxDeltaEncoder();
    const antigravity = { ...calculatorSnapshot(9), frontApp: { bundle: "com.google.antigravity", title: "Antigravity", pid: 9 }, windowRect: undefined, elements: [] };
    axDelta.encode(antigravity);
    const clickText = vi.fn(async () => ({ ok: true, epoch: 0, completed: 1, matchedBy: "ax" as const, matchedText: "1" }));
    const opened: string[][] = [];
    const ctx = makeToolCtx({
      axDelta,
      clickText,
      openRunner: async (argv) => {
        opened.push(argv);
      },
      manageWindow: (async (action: string) => ({ ok: false, action, error: "app 'Calculator' is not running" })) as never,
      execActions: (async () => ({ ok: true, epoch: 0, completed: 1, postAx: antigravity })) as never,
    });
    const res = await executeLiveTool({ id: "c7", name: "click", args: { text: "1", app: "计算器" } }, ctx);
    expect(opened.length).toBeGreaterThan(0);
    expect(res.result.ok).toBe(false);
    expect(res.result.dispatched).toBe(false);
    expect(clickText).not.toHaveBeenCalled();
  });

  it("[B6.8] Gmail replay: a click a few px off a row checkbox snaps onto it; on a row title it does not", async () => {
    const { snapToNearbyControl } = await import("../src/live/ui-digest.js");
    const gmail: LiveAxSnapshot = {
      ...calculatorSnapshot(10),
      frontApp: { bundle: "com.google.Chrome", title: "Google Chrome", pid: 7 },
      windowRect: [0, 0.03, 1, 0.97],
      elements: [
        { id: "c1", r: "check", b: [0.2547, 0.3396, 0.0078, 0.0139] },
        { id: "c2", r: "check", b: [0.2547, 0.3757, 0.0078, 0.0139] },
        { id: "t1", r: "text", t: "Temu 限时优惠", b: [0.29, 0.338, 0.2, 0.016] },
      ],
    };
    // 6 px left of the first checkbox, vertically inside it.
    expect(snapToNearbyControl(gmail, [0.2525, 0.345])).toEqual({ point: [0.2586, 0.3466], label: "[复选框]" });
    // On the sender/subject text: never steal the click.
    expect(snapToNearbyControl(gmail, [0.295, 0.346])).toBeUndefined();
    // Halfway between two checkboxes: ambiguous, no snap.
    expect(snapToNearbyControl(gmail, [0.2586, 0.3624])).toBeUndefined();
  });

  it("[B6.9] same-app click on an empty container with no visual change is reported as a miss with nearby controls", async () => {
    const axDelta = new AxDeltaEncoder();
    axDelta.encode({
      ...calculatorSnapshot(11),
      frontApp: { bundle: "com.google.Chrome", title: "Google Chrome", pid: 7 },
      windowRect: [0, 0.03, 1, 0.97],
      elements: [
        { id: "sa", r: "check", b: [0.2551, 0.27, 0.0078, 0.0139] },
        { id: "rf", r: "btn", t: "刷新", b: [0.29, 0.268, 0.012, 0.02] },
      ],
    });
    const execActions = vi.fn(async () => ({
      ok: true,
      epoch: 0,
      completed: 1,
      visualChanged: false,
      clickedPoint: [0.275, 0.3] as [number, number],
      hitElement: { app: "Google Chrome", role: "other", bounds: [0.2551, 0.2563, 0.5773, 0.0674] as [number, number, number, number], bundle: "com.google.Chrome" },
    }));
    const ctx = makeToolCtx({ axDelta, execActions: execActions as never });
    const res = await executeLiveTool({ id: "g1", name: "click", args: { x: 275, y: 300 } }, ctx);
    expect(res.result).toMatchObject({ ok: false, missedTarget: true });
    expect(res.result.nearby).toEqual(expect.arrayContaining(["[复选框]@259,277", "刷新@296,278"]));
  });

  it("[B6.10] text click with an explicit point caps the search radius so a same-named control elsewhere is not clicked", async () => {
    const clickText = vi.fn(async () => ({ ok: false, epoch: 0, completed: 0, error: "not found" }));
    const ctx = makeToolCtx({ clickText, execActions: (async () => ({ ok: true, epoch: 0, completed: 1 })) as never });
    await executeLiveTool({ id: "d1", name: "click", args: { text: "删除", x: 304, y: 254 } }, ctx);
    expect(clickText).toHaveBeenCalledWith(expect.objectContaining({ text: "删除", maxDist: 0.06 }));
  });

  it("[B6.6] separate toolCall frames (open Calculator, then type) run in arrival order — typing never races the window", async () => {
    const events: string[] = [];
    let adapterCb!: BrainCallbacks;
    let onHelperEvent!: (msg: Record<string, unknown>) => void;
    const helper: LiveHelperBridge = {
      supported: () => true,
      access: async () => ({ recording: true, trusted: true }),
      openLive: vi.fn(async (_id, _p, cb) => {
        onHelperEvent = cb;
      }),
      sendLive: vi.fn((_id, msg) => {
        if (msg.t === "live.window") {
          events.push(`window:${String(msg.action)}`);
          setTimeout(() => {
            events.push("window:done");
            onHelperEvent({ t: "live.window.result", reqId: msg.reqId, ok: true, app: "计算器", onActiveDisplay: true });
          }, 40);
        } else if (msg.t === "live.exec") {
          const actions = msg.actions as Array<{ kind: string }>;
          const probe = actions.every((a) => a.kind === "wait");
          if (!probe) events.push(`exec:${actions.map((a) => a.kind).join("+")}`);
          onHelperEvent({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: actions.length });
        }
      }),
      closeLive: vi.fn(),
    };
    const home = mkdtempSync(join(tmpdir(), "linkshell-bench-lane-"));
    const mgr = new LiveSessionManager({
      home,
      helper,
      notifier: { state: vi.fn(), overlay: vi.fn(), transcript: vi.fn(), confirmRequired: vi.fn(), usage: vi.fn(), audioOut: vi.fn(), audioFlush: vi.fn() },
      createAdapter: () => ({
        provider: "gemini-live",
        model: "models/gemini-4-live",
        inputSampleRate: 16000,
        outputSampleRate: 24000,
        supportsNonBlockingTools: true,
        async connect(_o, cb) {
          adapterCb = cb;
          cb.onReady();
        },
        sendAudio: vi.fn(),
        sendAudioStreamEnd: vi.fn(),
        sendVideoFrame: vi.fn(),
        sendAxContext: vi.fn(),
        sendSteerText: vi.fn(),
        sendToolResponses: vi.fn(),
        cancelResponse: vi.fn(),
        close: vi.fn(),
      }),
      openRunner: async () => {
        events.push("open");
      },
      startupWorkspaceWaitMs: 0,
      postActionFrameWaitMs: 0,
      env: () => ({ GEMINI_API_KEY: "test-key" }),
    });
    try {
      await mgr.start({ mode: "copilot" });
      adapterCb.onToolCalls([{ id: "w1", name: "window", args: { action: "open", app: "Calculator" } }]);
      await new Promise((r) => setTimeout(r, 3));
      adapterCb.onToolCalls([{ id: "t1", name: "type_text", args: { text: "267*656=" } }]);
      await new Promise((r) => setTimeout(r, 160));
      expect(events.indexOf("exec:type")).toBeGreaterThan(events.indexOf("window:done"));
      expect(events.indexOf("window:done")).toBeGreaterThan(-1);
    } finally {
      await mgr.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
