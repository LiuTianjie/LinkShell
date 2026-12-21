import { describe, expect, it } from "vitest";
import { AxDeltaEncoder } from "../src/live/ax-delta.js";
import {
  extractMidSpeechFastCommands,
  matchFastDesktopCommand,
  matchesFastCommandDedup,
} from "../src/live/fast-commands.js";
import { LiveActionGuard } from "../src/live/guard.js";
import { LiveSettingsStore, type SecretBackend } from "../src/live/settings.js";
import { executeLiveTool, type LiveToolContext } from "../src/live/tools.js";

function makeToolCtx(overrides: Partial<LiveToolContext> = {}): LiveToolContext {
  return {
    mode: () => "copilot",
    epoch: () => 0,
    displayId: () => "main",
    axDelta: new AxDeltaEncoder(),
    guard: new LiveActionGuard(),
    execActions: async (actions) => ({ ok: true, epoch: 0, completed: actions.length }),
    requestRoi: async () => true,
    setOverlay: () => {},
    awaitConfirm: async () => true,
    onActionTranscript: () => {},
    ...overrides,
  };
}

describe("Freefall L-1 deterministic fast-command channel", () => {
  it("matches single-clause deterministic desktop commands and rejects compound/negated sentences", () => {
    expect(matchFastDesktopCommand("全屏")).toMatchObject({
      name: "manage_window",
      args: { action: "fullscreen" },
      dedupGroup: "fullscreen",
    });
    expect(matchFastDesktopCommand("帮我进入全屏幕吧！")).toMatchObject({
      name: "manage_window",
      args: { action: "fullscreen" },
      dedupGroup: "fullscreen",
    });
    expect(matchFastDesktopCommand("退出全屏")).toMatchObject({
      name: "manage_window",
      args: { action: "exit_fullscreen" },
      dedupGroup: "exit_fullscreen",
    });
    expect(matchFastDesktopCommand("往下滑一点")).toMatchObject({
      name: "scroll",
      args: { x: 0.5, y: 0.5, dy: -6 },
      dedupGroup: "scroll_down",
    });
    expect(matchFastDesktopCommand("清空画布")).toMatchObject({
      name: "desktop_canvas",
      args: { action: "clear" },
      dedupGroup: "canvas_clear",
    });
    expect(matchFastDesktopCommand("把字体放大三次")).toMatchObject({
      name: "press_key",
      args: { key: "=", mods: ["meta"], repeat: 3 },
      dedupGroup: "zoom_in",
    });
    expect(matchFastDesktopCommand("静音")).toMatchObject({
      name: "mac_system",
      args: { action: "volume", mute: true },
      dedupGroup: "volume_mute",
    });
    expect(matchFastDesktopCommand("打开微信")).toMatchObject({
      name: "open_app",
      args: { name: "WeChat", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "wechat",
    });
    expect(matchFastDesktopCommand("切到 Ghosty")).toMatchObject({
      name: "open_app",
      args: { name: "Ghostty", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "ghostty",
    });
    expect(matchFastDesktopCommand("打开 Ghostty 终端")).toMatchObject({
      name: "open_app",
      args: { name: "Ghostty", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "ghostty",
    });
    expect(matchFastDesktopCommand("打开终端")).toMatchObject({
      name: "open_app",
      args: { name: "Terminal", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "terminal",
    });
    expect(matchFastDesktopCommand("打开我的终端")).toMatchObject({
      name: "open_app",
      args: { name: "Terminal", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "terminal",
    });
    expect(matchFastDesktopCommand("打开一下 Safari 浏览器")).toMatchObject({
      name: "open_app",
      args: { name: "Safari", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "safari",
    });
    expect(matchFastDesktopCommand("打开那个微信")).toMatchObject({
      name: "open_app",
      args: { name: "WeChat", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "wechat",
    });
    expect(matchFastDesktopCommand("关闭我的微信")).toMatchObject({
      name: "manage_window",
      args: { action: "close", app: "WeChat" },
      dedupGroup: "window_close",
      dedupTarget: "wechat",
    });
    expect(matchFastDesktopCommand("把那个 Safari 浏览器关掉")).toMatchObject({
      name: "manage_window",
      args: { action: "close", app: "Safari" },
      dedupGroup: "window_close",
      dedupTarget: "safari",
    });
    expect(matchFastDesktopCommand("打开 Chrome 浏览器")).toMatchObject({
      name: "open_app",
      args: { name: "Google Chrome", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "google chrome",
    });
    expect(matchFastDesktopCommand("打开 iTerm2")).toMatchObject({
      name: "open_app",
      args: { name: "iTerm", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "iterm",
    });
    expect(matchFastDesktopCommand("打开 Arc")).toMatchObject({
      name: "open_app",
      args: { name: "Arc", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "arc",
    });
    expect(matchFastDesktopCommand("启动火狐浏览器")).toMatchObject({
      name: "open_app",
      args: { name: "Firefox", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "firefox",
    });
    expect(matchFastDesktopCommand("启动谷歌浏览器")).toMatchObject({
      name: "open_app",
      args: { name: "Google Chrome", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupTarget: "google chrome",
    });
    expect(matchFastDesktopCommand("铺满左半边")).toMatchObject({
      name: "manage_window",
      args: { action: "left" },
      dedupGroup: "window_left",
    });
    expect(matchFastDesktopCommand("靠右")).toMatchObject({
      name: "manage_window",
      args: { action: "right" },
      dedupGroup: "window_right",
    });
    expect(matchFastDesktopCommand("最大化")).toMatchObject({
      name: "manage_window",
      args: { action: "max" },
      dedupGroup: "window_max",
    });
    expect(matchFastDesktopCommand("最小化")).toMatchObject({
      name: "manage_window",
      args: { action: "minimize" },
      dedupGroup: "window_minimize",
    });
    expect(matchFastDesktopCommand("关闭微信")).toMatchObject({
      name: "manage_window",
      args: { action: "close", app: "WeChat" },
      dedupGroup: "window_close",
      dedupTarget: "wechat",
    });
    expect(matchFastDesktopCommand("去掉西高地")).toMatchObject({
      name: "desktop_canvas",
      args: { action: "clear" },
      dedupGroup: "canvas_clear",
    });
    expect(matchFastDesktopCommand("把西高地移到最右边", { activeCanvasIds: ["westie_1"] })).toMatchObject({
      name: "desktop_canvas",
      args: { action: "move", id: "westie_1", anchor: "center-right" },
      dedupGroup: "canvas_move",
      dedupTarget: "center-right",
    });
    expect(matchFastDesktopCommand("放到右上角", { activeCanvasIds: ["westie_1"] })).toMatchObject({
      name: "desktop_canvas",
      args: { action: "move", id: "westie_1", anchor: "top-right" },
      dedupGroup: "canvas_move",
      dedupTarget: "top-right",
    });
    // Canvas anchor move MUST NOT fire when 0 or >1 canvas objects are active.
    expect(matchFastDesktopCommand("放到右上角", { activeCanvasIds: [] })).toBeUndefined();
    expect(matchFastDesktopCommand("放到右上角", { activeCanvasIds: ["a", "b"] })).toBeUndefined();

    // Multi-step, bare-close, or negated sentences MUST pass through to cloud LLM untouched.
    expect(matchFastDesktopCommand("打开终端然后全屏")).toBeUndefined();
    expect(matchFastDesktopCommand("不要全屏")).toBeUndefined();
    expect(matchFastDesktopCommand("不要再放大")).toBeUndefined();
    expect(matchFastDesktopCommand("别打开微信")).toBeUndefined();
    expect(matchFastDesktopCommand("关闭")).toBeUndefined();
    expect(matchFastDesktopCommand("关掉吧")).toBeUndefined();
    expect(matchFastDesktopCommand("把西高地移到最右边")).toBeUndefined();
    expect(matchFastDesktopCommand("打开 Chrome 帮我查天气")).toBeUndefined();
    expect(matchFastDesktopCommand("打开 Safari 浏览器看一下 Gmail 邮件")).toBeUndefined();
    expect(matchFastDesktopCommand("打开微信帮我看未读")).toBeUndefined();
    expect(matchFastDesktopCommand("打开终端画个佛祖")).toBeUndefined();
  });

  it("extracts mid-speech streaming lead clauses clause-by-clause while enforcing causal & negation safety", () => {
    // Streaming incremental chunks for "打开 Ghostty，然后全屏，再把字体放大三次"
    const matched = new Set<string>();
    expect(extractMidSpeechFastCommands("打开", matched)).toEqual([]);
    expect(extractMidSpeechFastCommands("打开 Ghost", matched)).toEqual([]);

    const step1 = extractMidSpeechFastCommands("打开 Ghostty，", matched);
    expect(step1).toHaveLength(1);
    expect(step1[0]).toMatchObject({
      name: "open_app",
      args: { name: "Ghostty", moveToCurrentDisplay: true },
      dedupGroup: "open_app",
      dedupKey: "open_app:ghostty",
    });

    const step2 = extractMidSpeechFastCommands("打开 Ghostty，然后全屏，", matched);
    expect(step2).toHaveLength(1);
    expect(step2[0]).toMatchObject({
      name: "manage_window",
      args: { action: "fullscreen" },
      dedupGroup: "fullscreen",
      dedupKey: "fullscreen",
    });

    // Trailing clause without final boundary waits until final / punctuation.
    expect(extractMidSpeechFastCommands("打开 Ghostty，然后全屏，再把字体放大三次", matched)).toEqual([]);

    // On final transcript (`includeTrailing: true`), fires ONLY the remaining clause.
    const step3 = extractMidSpeechFastCommands("打开 Ghostty，然后全屏，再把字体放大三次", matched, {
      includeTrailing: true,
    });
    expect(step3).toHaveLength(1);
    expect(step3[0]).toMatchObject({
      name: "press_key",
      args: { key: "=", mods: ["meta"], repeat: 3 },
      dedupGroup: "zoom_in",
      dedupKey: "zoom_in",
    });

    // Regression (#166): "先打开 Ghostty 终端，然后把它全屏，再把字体放大三次" must emit all 3 clauses incrementally!
    const regMatched = new Set<string>();
    expect(extractMidSpeechFastCommands("先打开 Ghostty 终端，", regMatched)).toMatchObject([
      { name: "open_app", args: { name: "Ghostty", moveToCurrentDisplay: true }, dedupKey: "open_app:ghostty" },
    ]);
    expect(extractMidSpeechFastCommands("先打开 Ghostty 终端，然后把它全屏，", regMatched)).toMatchObject([
      { name: "manage_window", args: { action: "fullscreen" }, dedupKey: "fullscreen" },
    ]);
    expect(
      extractMidSpeechFastCommands("先打开 Ghostty 终端，然后把它全屏，再把字体放大三次", regMatched, {
        includeTrailing: true,
      }),
    ).toMatchObject([
      { name: "press_key", args: { key: "=", mods: ["meta"], repeat: 3 }, dedupKey: "zoom_in" },
    ]);

    // Conjunction-only streaming without commas: "打开终端然后全屏再靠左"
    const conjMatched = new Set<string>();
    expect(extractMidSpeechFastCommands("打开终端然后", conjMatched)).toMatchObject([
      { name: "open_app", args: { name: "Terminal" } },
    ]);
    expect(extractMidSpeechFastCommands("打开终端然后全屏再", conjMatched)).toMatchObject([
      { name: "manage_window", args: { action: "fullscreen" } },
    ]);

    // Safe lead-in followed by cloud task: executes lead-in ONLY, leaves cloud task untouched.
    const leadMatched = new Set<string>();
    expect(extractMidSpeechFastCommands("打开 Chrome，帮我查今天天气", leadMatched, { includeTrailing: true })).toMatchObject([
      { name: "open_app", args: { name: "Google Chrome" } },
    ]);

    // Causal safety: never jump ahead to step 2 when step 1 is an unexecuted cloud action!
    expect(extractMidSpeechFastCommands("先保存这个文件，然后关闭 VS Code", new Set(), { includeTrailing: true })).toEqual([]);
    expect(extractMidSpeechFastCommands("不要打开微信，然后全屏", new Set(), { includeTrailing: true })).toEqual([]);
    expect(extractMidSpeechFastCommands("不要再全屏，也别放大字体", new Set(), { includeTrailing: true })).toEqual([]);

    // Canvas anchor move mid-speech when exactly 1 canvas object is active.
    const canvasMatched = new Set<string>();
    expect(
      extractMidSpeechFastCommands("放到右上角，然后打开飞书", canvasMatched, {
        activeCanvasIds: ["westie_1"],
      }),
    ).toMatchObject([
      { name: "desktop_canvas", args: { action: "move", id: "westie_1", anchor: "top-right" }, dedupGroup: "canvas_move" },
    ]);
  });

  it("handles possessive/filler prefixes and zero-comma Chinese verb-transition clauses mid-speech", () => {
    // 1. "打开我的终端。然后画一个..." emits Terminal immediately at period or trailing space.
    const termMatched = new Set<string>();
    expect(extractMidSpeechFastCommands("打开我的终端。", termMatched)).toMatchObject([
      { name: "open_app", args: { name: "Terminal", moveToCurrentDisplay: true }, dedupKey: "open_app:terminal" },
    ]);
    expect(extractMidSpeechFastCommands("打开我的终端。然后画一个西高地", termMatched, { includeTrailing: true })).toEqual([]);

    const spaceMatched = new Set<string>();
    expect(extractMidSpeechFastCommands("打开我的终端 ", spaceMatched)).toMatchObject([
      { name: "open_app", args: { name: "Terminal", moveToCurrentDisplay: true }, dedupKey: "open_app:terminal" },
    ]);

    // 2. Zero-comma "打开 Safari 浏览器看一下 Gmail 邮件" fires Safari the instant "看" arrives!
    const safariMatched = new Set<string>();
    expect(extractMidSpeechFastCommands("打开 Safari 浏览器", safariMatched)).toEqual([]);
    expect(extractMidSpeechFastCommands("打开 Safari 浏览器看", safariMatched)).toMatchObject([
      { name: "open_app", args: { name: "Safari", moveToCurrentDisplay: true }, dedupKey: "open_app:safari" },
    ]);
    expect(
      extractMidSpeechFastCommands("打开 Safari 浏览器看一下 Gmail 邮件", safariMatched, { includeTrailing: true }),
    ).toEqual([]);

    // Also works with filler prefix "一下"
    expect(extractMidSpeechFastCommands("打开一下 Safari 浏览器看一下 Gmail", new Set())).toMatchObject([
      { name: "open_app", args: { name: "Safari", moveToCurrentDisplay: true }, dedupKey: "open_app:safari" },
    ]);

    // 3. Zero-comma "打开微信帮我看未读" & "打开终端画个佛祖"
    expect(extractMidSpeechFastCommands("打开微信帮我看未读", new Set())).toMatchObject([
      { name: "open_app", args: { name: "WeChat", moveToCurrentDisplay: true }, dedupKey: "open_app:wechat" },
    ]);
    expect(extractMidSpeechFastCommands("打开那个微信帮我看看未读", new Set())).toMatchObject([
      { name: "open_app", args: { name: "WeChat", moveToCurrentDisplay: true }, dedupKey: "open_app:wechat" },
    ]);
    expect(extractMidSpeechFastCommands("打开终端画个佛祖", new Set())).toMatchObject([
      { name: "open_app", args: { name: "Terminal", moveToCurrentDisplay: true }, dedupKey: "open_app:terminal" },
    ]);

    // 4. Zero-comma chained fast commands: "先打开 Ghostty 终端全屏，再把字体放大三次"
    const chainMatched = new Set<string>();
    expect(extractMidSpeechFastCommands("先打开 Ghostty 终端全屏，", chainMatched)).toMatchObject([
      { name: "open_app", args: { name: "Ghostty" }, dedupKey: "open_app:ghostty" },
      { name: "manage_window", args: { action: "fullscreen" }, dedupKey: "fullscreen" },
    ]);
    expect(
      extractMidSpeechFastCommands("先打开 Ghostty 终端全屏，再把字体放大三次", chainMatched, { includeTrailing: true }),
    ).toMatchObject([{ name: "press_key", args: { key: "=", mods: ["meta"], repeat: 3 }, dedupKey: "zoom_in" }]);

    // 5. Negated zero-comma phrases MUST NOT fire!
    expect(extractMidSpeechFastCommands("不要打开微信帮我看未读", new Set(), { includeTrailing: true })).toEqual([]);
    expect(extractMidSpeechFastCommands("先别打开 Safari 浏览器看邮件", new Set(), { includeTrailing: true })).toEqual([]);
  });

  it("deduplicates matching cloud tool calls across equivalent primitives (both LIVE_TOOLS and ACTION_TOOLS)", () => {
    expect(
      matchesFastCommandDedup({ id: "c1", name: "manage_window", args: { action: "fullscreen" } }, "fullscreen"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "c1b", name: "window", args: { action: "fullscreen" } }, "fullscreen"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "c2", name: "app_menu", args: { action: "trigger", query: "进入全屏幕" } }, "fullscreen"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "c3", name: "press_key", args: { key: "f", mods: ["ctrl", "meta"] } }, "fullscreen"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "c4", name: "thinker:press_key", args: { key: "+", mods: ["cmd"] } }, "zoom_in"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "c5", name: "open_app", args: { name: "Terminal" } }, "fullscreen"),
    ).toBe(false);

    // open_app dedup matches both `open_app` and `window(action='open')` with alias awareness, rejecting other apps.
    expect(
      matchesFastCommandDedup({ id: "o1", name: "open_app", args: { name: "Ghostty" } }, "open_app", "ghostty"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "o2", name: "window", args: { action: "open", app: "Ghosty" } }, "open_app", "ghostty"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "o2b", name: "window", args: { action: "open", app: "Safari.app" } }, "open_app", "safari"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "o2c", name: "manage_window", args: { action: "open", app: "我的终端" } }, "open_app", "terminal"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "o3", name: "window", args: { action: "open", app: "Chrome" } }, "open_app", "ghostty"),
    ).toBe(false);

    // window layout & close dedup
    expect(
      matchesFastCommandDedup({ id: "w1", name: "window", args: { action: "left" } }, "window_left"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "w2", name: "window", args: { action: "close", app: "微信" } }, "window_close", "wechat"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "w3", name: "window", args: { action: "close", app: "Chrome" } }, "window_close", "wechat"),
    ).toBe(false);

    // canvas_move dedup (anchor match + raw-rect fallback + mismatch guard)
    expect(
      matchesFastCommandDedup({ id: "m1", name: "canvas", args: { action: "move", id: "w1", anchor: "top-right" } }, "canvas_move", "top-right"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "m2", name: "desktop_canvas", args: { action: "move", id: "w1", rect: [0.73, 0.05, 0.24, 0.28] } }, "canvas_move", "top-right"),
    ).toBe(true);
    expect(
      matchesFastCommandDedup({ id: "m3", name: "canvas", args: { action: "move", id: "w1", anchor: "bottom-left" } }, "canvas_move", "top-right"),
    ).toBe(false);
  });
});

describe("Audit bug fixes: 0..1000 coords, ACTION_TOOLS mappings, AxDelta.formatFull, GeminiActionAdapter", () => {
  it("normalizes both [0,1] and (1,1000] coordinates on click_xy & desktop_canvas while rejecting >1000", async () => {
    const executed: unknown[] = [];
    const canvasPayloads: Array<Record<string, unknown>> = [];
    const ctx = makeToolCtx({
      execActions: async (actions) => {
        executed.push(actions);
        return { ok: true, epoch: 0, completed: actions.length };
      },
      sendCanvas: async (payload) => {
        canvasPayloads.push(payload);
        return { ok: true, id: String(payload.id ?? "c1") };
      },
    });

    const ok1000 = await executeLiveTool({ id: "k1", name: "click_xy", args: { x: 850, y: 120 } }, ctx);
    expect(ok1000.result.ok).toBe(true);
    expect(executed[0]).toEqual([{ kind: "click", x: 0.85, y: 0.12, button: "left", clicks: 1 }]);

    const badPixel = await executeLiveTool({ id: "k2", name: "click_xy", args: { x: 1920, y: 1080 } }, ctx);
    expect(badPixel.result.ok).toBe(false);

    const moved = await executeLiveTool(
      { id: "m1", name: "desktop_canvas", args: { action: "move", id: "westie", rect: [740, 300, 230, 340] } },
      ctx,
    );
    expect(moved.result.ok).toBe(true);
    expect(canvasPayloads[0]?.rect).toEqual([0.74, 0.3, 0.23, 0.34]);
  });

  it("maps ACTION_TOOLS canvas(annotate_text|list) and system(delegate_agent|clipboard) accurately", async () => {
    const canvasPayloads: Array<Record<string, unknown>> = [];
    const delegated: Array<Record<string, unknown>> = [];
    const ctx = makeToolCtx({
      sendCanvas: async (payload) => {
        canvasPayloads.push(payload);
        return { ok: true, id: String(payload.id ?? "hl_1") };
      },
      listCanvasIds: () => ["westie_1", "score_1"],
      hub: {
        createSession: async (opts: Record<string, unknown>) => {
          delegated.push(opts);
          return { id: "s_1", state: "running" };
        },
      } as unknown as LiveToolContext["hub"],
    });

    const hl = await executeLiveTool(
      { id: "a1", name: "canvas", args: { action: "annotate_text", id: "hl_1", text: "Hello" } },
      ctx,
    );
    expect(hl.result.ok).toBe(true);
    expect(canvasPayloads[0]?.action).toBe("highlight_text");

    const list = await executeLiveTool({ id: "a2", name: "canvas", args: { action: "list" } }, ctx);
    expect(list.result).toMatchObject({ ok: true, action: "list", activeIds: ["westie_1", "score_1"], count: 2 });

    const del = await executeLiveTool(
      { id: "a3", name: "system", args: { action: "delegate_agent", agent: "codex", task: "Run tests" } },
      ctx,
    );
    expect(del.result.ok).toBe(true);
    expect(delegated[0]).toMatchObject({ agent: "codex", prompt: [{ type: "text", text: "Run tests" }] });
  });

  it("AxDeltaEncoder.formatFull always emits the full snapshot even after incremental deltas", () => {
    const enc = new AxDeltaEncoder();
    const s1 = {
      seq: 1,
      tsMs: 1000,
      hash: "h1",
      display: { id: "main", w: 1920, h: 1080 },
      frontApp: { bundle: "com.apple.Terminal", pid: 10, title: "zsh" },
      elements: [
        { id: "e1", r: "btn", t: "A", b: [0.1, 0.1, 0.1, 0.1] as [number, number, number, number] },
        { id: "e2", r: "btn", t: "B", b: [0.2, 0.1, 0.1, 0.1] as [number, number, number, number] },
        { id: "e3", r: "btn", t: "C", b: [0.3, 0.1, 0.1, 0.1] as [number, number, number, number] },
        { id: "e4", r: "btn", t: "D", b: [0.4, 0.1, 0.1, 0.1] as [number, number, number, number] },
      ],
    };
    enc.encode(s1);
    const s2 = {
      ...s1,
      seq: 2,
      hash: "h2",
      elements: [
        ...s1.elements.slice(0, 3),
        { id: "e4", r: "btn", t: "D2", b: [0.4, 0.1, 0.1, 0.1] as [number, number, number, number] },
      ],
    };
    const delta = enc.encode(s2);
    expect(delta.isDelta).toBe(true);
    const full = enc.formatFull(s2);
    expect(full).toContain("[AX#2 ");
    expect(full).toContain('e1 btn "A"');
    expect(full).toContain('e4 btn "D2"');
  });

  it("stores and clears the BYOK Gemini API Key for the built-in Gemini 4 Live profile", async () => {
    const storeMap = new Map<string, string>();
    const secrets: SecretBackend = {
      read: async (id) => storeMap.get(id),
      write: async (id, secret) => {
        storeMap.set(id, secret);
      },
      remove: async (id) => {
        storeMap.delete(id);
      },
    };
    const settings = new LiveSettingsStore({
      home: "/tmp/linkshell-nonexistent-byok-test",
      env: () => ({}),
      secrets,
    });

    const before = await settings.listViews();
    expect(before.profiles).toHaveLength(1);
    expect(before.profiles[0]).toMatchObject({ id: "gemini-4-live", configured: false });

    const saved = await settings.setSecret("gemini-4-live", "AIzaSharedTestKey9876");
    expect(saved.configured).toBe(true);
    expect(saved.hint).toBe("...9876");

    const after = await settings.listViews();
    expect(after.profiles[0]).toMatchObject({ id: "gemini-4-live", configured: true, keySource: "keychain", hint: "...9876" });

    await settings.setSecret("gemini-4-live", "");
    const cleared = await settings.listViews();
    expect(cleared.profiles[0]?.configured).toBe(false);
  });

  it("normalizes multi-waypoint drag_xy coordinates for both [0,1] and (1,1000] scales", async () => {
    const executed: unknown[] = [];
    const ctx = makeToolCtx({
      execActions: async (actions) => {
        executed.push(actions);
        return { ok: true, epoch: 0, completed: actions.length, dispatched: true, effectObserved: true, execMs: 42 };
      },
    });

    const res = await executeLiveTool(
      {
        id: "d1",
        name: "drag_xy",
        args: {
          from: [200, 300],
          to: [800, 600],
          waypoints: [
            [400, 250],
            [0.6, 0.5],
          ],
        },
      },
      ctx,
    );

    expect(res.result.ok).toBe(true);
    expect(res.result.dispatched).toBe(true);
    expect(res.result.effectObserved).toBe(true);
    expect(res.result.execMs).toBe(42);
    expect(executed[0]).toEqual([
      {
        kind: "drag",
        from: [0.2, 0.3],
        to: [0.8, 0.6],
        waypoints: [
          [0.4, 0.25],
          [0.6, 0.5],
        ],
      },
    ]);
  });
});
