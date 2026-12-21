import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LiveAction, LiveAxSnapshot, LiveOverlayItem } from "@linkshell/wire";
import { AxDeltaEncoder } from "../src/live/ax-delta.js";
import { LiveActionGuard, validateWritePath } from "../src/live/guard.js";
import { LiveMemoryStore } from "../src/live/memory.js";
import {
  ACTION_TOOLS,
  CANVAS_ANCHORS,
  detectBlockedGuiOsascript,
  executeLiveTool,
  findClosestMacApps,
  formatSafeToolArgs,
  LIVE_TOOLS,
  parseDuckDuckGoHtml,
  resolveCanvasAnchor,
  resolveMacAppName,
  sanitizeActions,
  sanitizeSvgOverlay,
  type ExecResult,
  type LiveToolContext,
  type WindowActionResult,
} from "../src/live/tools.js";

function makeToolCtx(overrides: Partial<LiveToolContext> = {}) {
  const overlays: LiveOverlayItem[][] = [];
  const transcripts: string[] = [];
  const recordedFacts: Array<Record<string, unknown>> = [];
  const opened: string[][] = [];
  const execCalls: LiveAction[][] = [];
  const windowCalls: Array<{ action: string; app?: string }> = [];
  let activeSketches: LiveOverlayItem[] = [];

  const ctx: LiveToolContext = {
    mode: () => "copilot",
    epoch: () => 0,
    displayId: () => "4",
    axDelta: new AxDeltaEncoder(),
    guard: new LiveActionGuard(1.5, "gemini-live", "models/gemini-4-live"),
    hasSpokenInTurn: () => false,
    getActiveSketches: () => activeSketches,
    setSketchOverlay: (items) => {
      activeSketches = items;
    },
    execActions: async (actions, epoch): Promise<ExecResult> => {
      execCalls.push(actions);
      return { ok: true, epoch, completed: actions.length, visualChanged: true, visualDiff: 14.2 };
    },
    requestRoi: async () => true,
    setOverlay: (items) => overlays.push(items),
    awaitConfirm: async () => true,
    onActionTranscript: (s) => transcripts.push(s),
    recordFact: (fact) => recordedFacts.push(fact as unknown as Record<string, unknown>),
    openRunner: async (argv) => {
      opened.push(argv);
    },
    manageWindow: async (action, app): Promise<WindowActionResult> => {
      windowCalls.push({ action, app });
      return { ok: true, app, onActiveDisplay: true, movedToDisplay: "4", frontApp: app };
    },
    installedAppsProvider: () => ["Google Chrome", "WeChat", "Feishu", "Safari", "Cursor", "Finder", "System Settings"],
    ...overrides,
  };
  return { ctx, overlays, transcripts, recordedFacts, opened, execCalls, windowCalls, getSketches: () => activeSketches };
}

describe("Live tools: SVG sanitizer, app aliases, gui_batch, pixel diff, and L0/L3 tools", () => {
  it("strictly sanitizes SVG XSS vectors (including HTML5 `/` attr separators & SMIL/anchor tags) while preserving valid artwork", () => {
    const hostile = [
      '```svg',
      '<svg/onload=alert(1) onclick="steal()">',
      '  <script>alert("xss")</script>',
      '  <scr<script></script>ipt>alert("nested")</scr</script>ipt>',
      '  <foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><img src="https://evil.com/x" onerror="alert(2)"/></body></foreignObject>',
      '  <iframe src="https://evil.com"></iframe>',
      '  <image href="https://evil.com/track.png" width="10" height="10"/>',
      '  <feImage xlink:href="//evil.com/fe.png"/>',
      '  <set attributeName="href" to="javascript:alert(3)"/>',
      '  <animate attributeName="href" values="https://evil.com"/>',
      '  <animateTransform attributeName="transform" onbegin="alert(1)"/>',
      '  <animateMotion path="M0 0"/>',
      '  <handler>alert(1)</handler>',
      '  <listener event="load" handler="#x"/>',
      '  <a/href="//evil.com/x"><text>phish</text></a>',
      '  <a href="javascript:alert(5)" xlink:href="https://evil.com/leak">link</a>',
      '  <style>@import url("https://evil.com/a.css"); .c { fill: url(//evil.com/p); background: expression(alert(4)); }</style>',
      '  <defs><linearGradient id="catGrad"><stop offset="0%" stop-color="#f97316"/><stop offset="100%" stop-color="#fb923c"/></linearGradient></defs>',
      '  <circle id="face" cx="500" cy="500" r="180" fill="url(#catGrad)" stroke="#18181b" stroke-width="6"/onmouseover="evil()"/>',
      '  <path d="M0 0"/onclick="alert(1)"/>',
      '  <use/href="//evil.com/x"/>',
      '  <use/href="#face"/>',
      '</svg>',
      '```',
    ].join("\n");

    const clean = sanitizeSvgOverlay(hostile);
    expect(clean).toBeDefined();
    expect(clean!).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(clean!).toContain('viewBox="0 0 1000 1000"');
    expect(clean!).toContain('fill="url(#catGrad)"');
    expect(clean!).toContain('href="#face"');
    expect(clean!).toContain('<path d="M0 0"/>');
    expect(clean!).toContain("<circle");

    expect(clean!).not.toMatch(/<script/i);
    expect(clean!).not.toMatch(/<foreignObject/i);
    expect(clean!).not.toMatch(/<iframe/i);
    expect(clean!).not.toMatch(/<image/i);
    expect(clean!).not.toMatch(/<feImage/i);
    expect(clean!).not.toMatch(/<set\b/i);
    expect(clean!).not.toMatch(/<animate/i);
    expect(clean!).not.toMatch(/<handler/i);
    expect(clean!).not.toMatch(/<listener/i);
    expect(clean!).not.toMatch(/<a(?:[\s/>])/i);
    expect(clean!).not.toMatch(/\bon(?:load|click|error|mouseover|begin)\s*=/i);
    expect(clean!).not.toMatch(/javascript:/i);
    expect(clean!).not.toMatch(/@import/i);
    expect(clean!).not.toMatch(/evil\.com/i);

    expect(sanitizeSvgOverlay("")).toBeUndefined();
    expect(sanitizeSvgOverlay("not svg at all")).toBeUndefined();
  });

  it("renders stroke-by-stroke SVG overlay with replace, append, and empty-string clear", async () => {
    const { ctx, overlays, getSketches } = makeToolCtx();
    const res1 = await executeLiveTool(
      {
        id: "svg1",
        name: "render_svg_overlay",
        args: { svg: '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="150" stroke="#f97316" fill="#fed7aa"/></svg>', ttl: 15000 },
      },
      ctx,
    );
    expect(res1.result).toMatchObject({ ok: true, layers: 1, animatedStrokeByStroke: true });
    expect(overlays.at(-1)?.[0]).toMatchObject({ k: "svg", ttl: 15000 });
    expect("append" in (overlays.at(-1)?.[0] ?? {})).toBe(false);

    const res2 = await executeLiveTool(
      {
        id: "svg2",
        name: "render_svg_overlay",
        args: { svg: '<path d="M400 450 Q500 560 600 450" stroke="#18181b" stroke-width="6" fill="none"/>', append: true },
      },
      ctx,
    );
    expect(res2.result).toMatchObject({ ok: true, layers: 2 });
    expect(overlays.at(-1)?.[0]).toMatchObject({ k: "svg", append: true });
    expect(getSketches()).toHaveLength(2);

    const res3 = await executeLiveTool({ id: "svg3", name: "render_svg_overlay", args: { svg: "" } }, ctx);
    expect(res3.result).toMatchObject({ ok: true, cleared: true });
    expect(overlays.at(-1)).toEqual([]);
    expect(getSketches()).toEqual([]);
  });

  it("resolves Chinese/English app aliases and pulls opened apps onto the active display truthfully", async () => {
    const installed = ["Google Chrome", "WeChat", "Feishu", "Cursor", "Finder", "System Settings", "Ghostty", "Obsidian"];
    expect(resolveMacAppName("微信", installed)).toBe("WeChat");
    expect(resolveMacAppName("Chrome", installed)).toBe("Google Chrome");
    expect(resolveMacAppName("飞书", installed)).toBe("Feishu");
    expect(resolveMacAppName("飞书", ["Lark", "Safari"])).toBe("Lark");
    expect(resolveMacAppName("访达", installed)).toBe("Finder");
    expect(resolveMacAppName("设置", installed)).toBe("System Settings");
    // ASR / typo fuzzy matching (e.g. "Ghosty" -> "Ghostty", "Obesidian" -> "Obsidian")
    expect(resolveMacAppName("Ghosty", installed)).toBe("Ghostty");
    expect(resolveMacAppName("Obesidian", installed)).toBe("Obsidian");
    expect(findClosestMacApps("Gohsty", installed)[0]).toBe("Ghostty");

    // Failed open_app returns closestApps instead of throwing an opaque error.
    const hMiss = makeToolCtx({
      installedAppsProvider: () => installed,
      openRunner: async () => {
        throw new Error("Unable to find application named 'NoSuchApp'");
      },
    });
    const rMiss = await executeLiveTool({ id: "oMiss", name: "open_app", args: { name: "GohstApp" } }, hMiss.ctx);
    expect(rMiss.result.ok).toBe(false);
    expect(rMiss.result.closestApps).toContain("Ghostty");

    // Happy path: open_app resolves alias and pulls window to current display.
    const h1 = makeToolCtx({ hasSpokenInTurn: () => true });
    const r1 = await executeLiveTool({ id: "o1", name: "open_app", args: { name: "Chrome" } }, h1.ctx);
    expect(h1.opened).toEqual([["-a", "Google Chrome"]]);
    expect(h1.windowCalls).toEqual([{ action: "move_here", app: "Google Chrome" }]);
    expect(r1.result).toMatchObject({ ok: true, app: "Google Chrome", onActiveDisplay: true, movedToDisplay: "4" });
    expect(r1.scheduling).toBe("SILENT");
    expect(h1.recordedFacts.some((f) => f.kind === "app" && f.value === "Google Chrome")).toBe(true);

    // Failure path: window refused to move (e.g. fullscreen space) -> truthful onActiveDisplay: false + WHEN_IDLE!
    const h2 = makeToolCtx({
      hasSpokenInTurn: () => true,
      manageWindow: async () => ({ ok: false, app: "Google Chrome", onActiveDisplay: false, error: "fullscreen space" }),
    });
    const r2 = await executeLiveTool({ id: "o2", name: "open_app", args: { name: "Chrome" } }, h2.ctx);
    expect(r2.result).toMatchObject({ ok: true, app: "Google Chrome", onActiveDisplay: false, windowWarning: "fullscreen space" });
    expect(r2.scheduling).toBe("WHEN_IDLE");
  });

  it("normalizes LLM tool-name aliases inside gui_batch and returns actionable errors on empty batches", async () => {
    const normalized = sanitizeActions(
      [
        { kind: "ax_click", id: "12" },
        { type: "click_xy", x: 0.4, y: 0.5 },
        { action: "type_text", text: "hello" },
        { kind: "press_key", key: "cmd+Return" },
        { kind: "hover_xy", point: [0.2, 0.3] },
        { kind: "drag_xy", fromX: 0.1, fromY: 0.2, toX: 0.7, toY: 0.8 },
      ],
      9,
    );
    expect(normalized).toEqual([
      { kind: "ax_press", axId: "e12", axSeq: 9 },
      { kind: "click", x: 0.4, y: 0.5, button: "left", clicks: 1 },
      { kind: "type", text: "hello" },
      { kind: "key", key: "Return", mods: ["meta"] },
      { kind: "move", x: 0.2, y: 0.3 },
      { kind: "drag", from: [0.1, 0.2], to: [0.7, 0.8] },
    ]);

    const { ctx } = makeToolCtx();
    const bad = await executeLiveTool({ id: "b1", name: "gui_batch", args: { actions: [{ bogus: true }] } }, ctx);
    expect(bad.result.ok).toBe(false);
    expect(String(bad.result.error)).toContain("gui_batch");
  });

  it("surfaces visualChanged & visualDiff on click_xy and prompts re-check when pixels did not change", async () => {
    const unchanged = makeToolCtx({
      hasSpokenInTurn: () => true,
      execActions: async (_a, epoch) => ({ ok: true, epoch, completed: 1, visualChanged: false, visualDiff: 0.42 }),
    });
    const rMiss = await executeLiveTool({ id: "c1", name: "click_xy", args: { x: 0.53, y: 0.97 } }, unchanged.ctx);
    expect(rMiss.result).toMatchObject({ ok: true, visualChanged: false, visualDiff: 0.42 });
    expect(String(rMiss.result.hint)).toContain("visualChanged=false");
    expect(rMiss.scheduling).toBe("WHEN_IDLE");

    const changed = makeToolCtx({
      hasSpokenInTurn: () => true,
      execActions: async (_a, epoch) => ({ ok: true, epoch, completed: 1, visualChanged: true, visualDiff: 18.75 }),
    });
    const rHit = await executeLiveTool({ id: "c2", name: "click_xy", args: { x: 0.5, y: 0.5 } }, changed.ctx);
    expect(rHit.result).toMatchObject({ ok: true, visualChanged: true, visualDiff: 18.75 });
    expect(rHit.result.hint).toBeUndefined();
    expect(rHit.scheduling).toBe("SILENT");
    // Click feedback emits ripple ONLY (no duplicate fake cursor overlapping macOS's real pointer).
    expect(changed.overlays.flat().every((item) => item.k !== "cursor")).toBe(true);
    expect(changed.overlays.flat().some((item) => item.k === "ripple")).toBe(true);
  });

  it("supports first-class drag_xy and hover_xy, DDG HTML parsing, and secret-safe tool arg logging", async () => {
    const { ctx, execCalls } = makeToolCtx();
    const dRes = await executeLiveTool({ id: "d1", name: "drag_xy", args: { from: [0.2, 0.3], to: [0.8, 0.4] } }, ctx);
    expect(dRes.result.ok).toBe(true);
    expect(execCalls[0]).toEqual([{ kind: "drag", from: [0.2, 0.3], to: [0.8, 0.4] }]);

    const hRes = await executeLiveTool({ id: "h1", name: "hover_xy", args: { x: 0.6, y: 0.25 } }, ctx);
    expect(hRes.result.ok).toBe(true);
    expect(execCalls[1]).toEqual([{ kind: "move", x: 0.6, y: 0.25 }]);

    const ddgHtml = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flxyhome.tifenxia.cn%2F">来学鸭官网</a><a class="result__snippet">大学直播课程平台</a>`;
    expect(parseDuckDuckGoHtml(ddgHtml)).toEqual([
      { title: "来学鸭官网", url: "https://lxyhome.tifenxia.cn/", snippet: "大学直播课程平台" },
    ]);

    expect(formatSafeToolArgs("type_text", { text: "my-secret-password" })).toBe("text=<18c>");
    expect(formatSafeToolArgs("write_file", { path: "/tmp/scene.py", content: "import bpy\n" })).toBe("path=/tmp/scene.py bytes=11");
    expect(formatSafeToolArgs("open_url", { url: "https://x.com?key=AIzaSy1234567890abcdefghijk" })).toContain("[REDACTED]");
    expect(LIVE_TOOLS.length).toBeLessThanOrEqual(24);
    expect(ACTION_TOOLS.length).toBeLessThanOrEqual(12);

    // desktop_canvas & end_session
    const canvasCalls: Array<Record<string, unknown>> = [];
    const endReasons: string[] = [];
    const hCanvas = makeToolCtx({
      sendCanvas: async (payload) => {
        canvasCalls.push(payload);
        return { ok: true, id: String(payload.id ?? "c1"), kind: "widget" };
      },
      requestEndSession: (reason) => endReasons.push(reason),
    });
    const cardRes = await executeLiveTool(
      {
        id: "dc1",
        name: "desktop_canvas",
        args: { action: "upsert_card", id: "nba", widget: "scoreboard", home: "Lakers", homeScore: "108", away: "Celtics", awayScore: "105" },
      },
      hCanvas.ctx,
    );
    expect(cardRes.result).toMatchObject({ ok: true, id: "nba", kind: "widget" });
    expect(canvasCalls[0]).toMatchObject({ action: "upsert_card", widget: "scoreboard", home: "Lakers" });

    const endRes = await executeLiveTool({ id: "end1", name: "end_session", args: { reason: "user_goodbye" } }, hCanvas.ctx);
    expect(endRes.result).toMatchObject({ ok: true, closingAfterReply: true, reason: "user_goodbye" });
    expect(endReasons).toEqual(["user_goodbye"]);
  });

  it("enforces write_file path guardrails and 200KB limit while allowing Blender/script authoring", async () => {
    expect(validateWritePath("/etc/passwd").ok).toBe(false);
    expect(validateWritePath("/System/Library/foo").ok).toBe(false);
    expect(validateWritePath("~/.ssh/id_rsa").ok).toBe(false);
    expect(validateWritePath("/tmp/.env").ok).toBe(false);
    expect(validateWritePath("/tmp/.env.production").ok).toBe(false);
    expect(validateWritePath("/tmp/live-gemini.key").ok).toBe(false);
    expect(validateWritePath("/Users/dev/.linkshell/auth.json").ok).toBe(false);
    expect(validateWritePath("/Users/dev/.linkshell/identity.json").ok).toBe(false);
    expect(validateWritePath("/tmp/blender_scene.py").ok).toBe(true);

    const written: Array<{ path: string; content: string }> = [];
    const { ctx } = makeToolCtx({
      writeFileRunner: (p, c) => {
        written.push({ path: p, content: c });
      },
    });

    const script = "import bpy\nbpy.ops.mesh.primitive_uv_sphere_add()\n";
    const okRes = await executeLiveTool(
      { id: "wf1", name: "write_file", args: { path: "/tmp/garfield_3d.py", content: script } },
      ctx,
    );
    expect(okRes.result).toMatchObject({ ok: true, bytes: Buffer.byteLength(script, "utf8") });
    expect(written).toHaveLength(1);

    const blocked = await executeLiveTool(
      { id: "wf2", name: "write_file", args: { path: "~/.ssh/authorized_keys", content: "ssh-rsa evil" } },
      ctx,
    );
    expect(blocked.result.ok).toBe(false);

    const tooBig = await executeLiveTool(
      { id: "wf3", name: "write_file", args: { path: "/tmp/huge.txt", content: "a".repeat(205 * 1024) } },
      ctx,
    );
    expect(tooBig.result.ok).toBe(false);
    expect(String(tooBig.result.error)).toContain("200 KB");
  });

  it("routes browser_action and mac_system cleanly with Tutor read-only enforcement and exec_shell timeoutMs", async () => {
    const shellTimeouts: Array<number | undefined> = [];
    const { ctx, recordedFacts } = makeToolCtx({
      shellRunner: async (_cmd, _cwd, timeoutMs) => {
        shellTimeouts.push(timeoutMs);
        return { stdout: "/Applications/Blender.app/Contents/MacOS/Blender\n", stderr: "" };
      },
      browserRunner: async (params) => {
        if (params.action === "list_tabs") {
          return {
            ok: true,
            action: "list_tabs",
            browser: "chrome",
            tabs: [{ windowIndex: 1, tabIndex: 1, title: "Docs", url: "https://example.com", active: true }],
          };
        }
        return { ok: true, action: params.action, browser: "chrome", title: "LXY", url: params.url };
      },
      systemSkillRunner: async (params) => ({
        ok: true,
        action: params.action,
        volume: params.level ?? 50,
        paths: params.action === "finder_selection" ? ["/Users/dev/demo.blend"] : undefined,
      }),
    });

    const sh = await executeLiveTool({ id: "s1", name: "exec_shell", args: { command: "which blender", timeoutMs: 25000 } }, ctx);
    expect(sh.result.ok).toBe(true);
    expect(shellTimeouts).toEqual([25000]);

    const tabs = await executeLiveTool({ id: "br1", name: "browser_action", args: { action: "list_tabs" } }, ctx);
    expect(tabs.result).toMatchObject({ ok: true, browser: "chrome" });
    expect(tabs.scheduling).toBe("WHEN_IDLE");

    const openedUrl = await executeLiveTool(
      { id: "br2", name: "browser_action", args: { action: "open_url", url: "https://lxyhome.tifenxia.cn/" } },
      ctx,
    );
    expect(openedUrl.result.ok).toBe(true);
    expect(recordedFacts.some((f) => f.kind === "url" && f.value === "https://lxyhome.tifenxia.cn/")).toBe(true);

    const vol = await executeLiveTool({ id: "sys1", name: "mac_system", args: { action: "volume", level: 60 } }, ctx);
    expect(vol.result).toMatchObject({ ok: true, volume: 60 });

    // Tutor mode allows read-only browser_action & mac_system, blocks mutations.
    const tutor = makeToolCtx({
      mode: () => "tutor",
      browserRunner: async (p) => ({ ok: true, action: p.action, tabs: [] }),
      systemSkillRunner: async (p) => ({ ok: true, action: p.action, paths: [] }),
    });
    expect((await executeLiveTool({ id: "tb1", name: "browser_action", args: { action: "list_tabs" } }, tutor.ctx)).result.ok).toBe(true);
    expect((await executeLiveTool({ id: "tb2", name: "browser_action", args: { action: "close_tab" } }, tutor.ctx)).result.ok).toBe(false);
    expect((await executeLiveTool({ id: "ts1", name: "mac_system", args: { action: "finder_selection" } }, tutor.ctx)).result.ok).toBe(true);
    expect((await executeLiveTool({ id: "ts2", name: "mac_system", args: { action: "volume", level: 80 } }, tutor.ctx)).result.ok).toBe(false);
    expect((await executeLiveTool({ id: "ts3", name: "mac_system", args: { action: "running_apps" } }, tutor.ctx)).result.ok).toBe(true);
    expect((await executeLiveTool({ id: "ts4", name: "mac_system", args: { action: "dock_apps" } }, tutor.ctx)).result.ok).toBe(true);
    expect((await executeLiveTool({ id: "ts5", name: "mac_system", args: { action: "reveal_in_finder", path: "/tmp" } }, tutor.ctx)).result.ok).toBe(false);
    expect((await executeLiveTool({ id: "ts6", name: "mac_system", args: { action: "clipboard_write", text: "secret" } }, tutor.ctx)).result.ok).toBe(false);
    expect(formatSafeToolArgs("mac_system", { action: "clipboard_write", text: "super-secret" })).toBe("action=clipboard_write text=<12c>");
  });

  it("prevents AX ID drift (e44@24 -> bottom edge), recovers via clickText, validates id+text, and honors right-click on AX id", async () => {
    const snap20: LiveAxSnapshot = {
      seq: 20,
      tsMs: 1000,
      display: { id: "4", w: 2560, h: 1440, scale: 1 },
      frontApp: { bundle: "com.google.GeminiMacOS", title: "Gemini", pid: 88 },
      sparse: false,
      hash: "h20",
      elements: [
        { id: "e44", r: "btn", t: "发起新对话", b: [0.11, 0.14, 0.08, 0.04], ax: ["press"] },
        { id: "e10", r: "btn", t: "Google Chrome", b: [0.48, 0.94, 0.04, 0.05], ax: ["press"] },
      ],
    };
    const snap24: LiveAxSnapshot = {
      seq: 24,
      tsMs: 2000,
      display: { id: "4", w: 2560, h: 1440, scale: 1 },
      frontApp: { bundle: "com.google.GeminiMacOS", title: "Gemini", pid: 88 },
      sparse: false,
      hash: "h24",
      elements: [
        // Drifted e44 now points to bottom-edge Finder desktop sliver (exact 17:59:38 bug!)
        { id: "e44", r: "other", b: [0.19, 0.99, 0.01, 0.01] },
        { id: "e47", r: "btn", t: "发起新对话", b: [0.11, 0.14, 0.08, 0.04], ax: ["press"] },
        { id: "e10", r: "btn", t: "Google Chrome", b: [0.48, 0.94, 0.04, 0.05], ax: ["press"] },
      ],
    };

    // 1. ax_click(id="e44", near=[0.152, 0.158]) recovers original title "发起新对话" via clickText instead of clicking (0.196, 0.994)!
    const textClicks: Array<{ text: string; near?: [number, number] }> = [];
    const h1 = makeToolCtx({
      clickText: async (params) => {
        textClicks.push({ text: params.text, near: params.near });
        return {
          ok: true,
          epoch: 0,
          completed: 1,
          matchedBy: "ax",
          matchedText: params.text,
          clickedPoint: [0.15, 0.16],
          visualChanged: true,
        };
      },
    });
    h1.ctx.axDelta.encode(snap20);
    h1.ctx.axDelta.encode(snap24);
    const rRecovered = await executeLiveTool(
      { id: "ax1", name: "ax_click", args: { id: "e44", near: [0.152, 0.158] } },
      h1.ctx,
    );
    expect(rRecovered.result).toMatchObject({ ok: true, recoveredFromAxDrift: true, originalAxId: "e44", matchedText: "发起新对话" });
    expect(textClicks).toEqual([{ text: "发起新对话", near: [0.152, 0.158] }]);
    expect(h1.execCalls).toHaveLength(0);

    // 2. When drifted element has no historical title (fresh drift), refuse with ax_drifted + nearbyElements!
    const h2 = makeToolCtx();
    h2.ctx.axDelta.encode(snap24);
    const rDrifted = await executeLiveTool(
      { id: "ax2", name: "ax_click", args: { id: "e44", near: [0.152, 0.158] } },
      h2.ctx,
    );
    expect(rDrifted.result).toMatchObject({ ok: false, abortedReason: "ax_drifted" });
    expect(Array.isArray(rDrifted.result.nearbyElements)).toBe(true);
    expect((rDrifted.result.nearbyElements as Array<{ id: string }>)[0]?.id).toBe("e47");
    expect(h2.execCalls).toHaveLength(0);

    // 3. When BOTH id and text are supplied and id drifted to a different label, route to clickText(text)!
    const rIdText = await executeLiveTool(
      { id: "ax3", name: "ax_click", args: { id: "e10", text: "发起新对话", near: [0.152, 0.158] } },
      h1.ctx,
    );
    expect(rIdText.result).toMatchObject({ ok: true, recoveredFromAxDrift: true, originalAxId: "e10", matchedText: "发起新对话" });

    // 4. Unlabeled bottom-edge sliver is rejected even without `near`!
    const rSliver = await executeLiveTool({ id: "ax4", name: "ax_click", args: { id: "e44" } }, h2.ctx);
    expect(rSliver.result).toMatchObject({ ok: false, abortedReason: "ax_drifted" });

    // 5. Right-clicking a valid Dock button by ID executes a real right click at its center.
    const rDock = await executeLiveTool({ id: "ax5", name: "ax_click", args: { id: "e10", button: "right" } }, h2.ctx);
    expect(rDock.result.ok).toBe(true);
    expect(h2.execCalls[0]).toEqual([{ kind: "click", x: 0.5, y: 0.965, button: "right", clicks: 1 }]);
  });

  it("supports visible run_in_terminal execution, truthful open_app launch reporting, internal open_url, and structured exec_shell errors", async () => {
    // 1. run_in_terminal stays in already-focused Ghostty without relaunching, types + Return visibly!
    const hTermFocused = makeToolCtx();
    hTermFocused.ctx.axDelta.encode({
      seq: 1,
      tsMs: 1000,
      display: { id: "4", w: 2560, h: 1440, scale: 1 },
      frontApp: { bundle: "com.mitchellh.ghostty", title: "zsh", pid: 77 },
      sparse: false,
      hash: "term1",
      elements: [],
    });
    const rFocused = await executeLiveTool(
      { id: "rt1", name: "run_in_terminal", args: { command: "cat ~/.zshrc" } },
      hTermFocused.ctx,
    );
    expect(rFocused.result).toMatchObject({ ok: true, app: "Ghostty", command: "cat ~/.zshrc", submitted: true, visibleInTerminal: true });
    expect(hTermFocused.opened).toHaveLength(0);
    expect(hTermFocused.execCalls[0]).toEqual([
      { kind: "type", text: "cat ~/.zshrc" },
      { kind: "key", key: "Return" },
    ]);

    // 2. run_in_terminal opens & focuses Terminal when another app is frontmost, and gates dangerous commands!
    let confirmedDanger = false;
    const hTermOther = makeToolCtx({
      installedAppsProvider: () => ["Terminal", "Ghostty", "Google Chrome"],
      awaitConfirm: async () => {
        confirmedDanger = true;
        return false;
      },
    });
    const rBlocked = await executeLiveTool(
      { id: "rt2", name: "run_in_terminal", args: { command: "rm -rf ~/" } },
      hTermOther.ctx,
    );
    expect(confirmedDanger).toBe(true);
    expect(rBlocked.result).toMatchObject({ ok: false, abortedReason: "denied_by_user" });
    expect(hTermOther.execCalls).toHaveLength(0);

    const rOpenTerm = await executeLiveTool(
      { id: "rt3", name: "run_in_terminal", args: { command: "ls -la", app: "Ghosty", clearLineFirst: true } },
      hTermOther.ctx,
    );
    expect(rOpenTerm.result).toMatchObject({ ok: true, app: "Ghostty", visibleInTerminal: true });
    expect(hTermOther.opened).toEqual([["-a", "Ghostty"]]);
    expect(hTermOther.windowCalls).toEqual([{ action: "move_here", app: "Ghostty" }]);
    expect(hTermOther.execCalls[0]).toEqual([
      { kind: "key", key: "u", mods: ["ctrl"] },
      { kind: "type", text: "ls -la" },
      { kind: "key", key: "Return" },
    ]);

    // 3. open_app returns launched: true + explicit truthfulness note when manageWindow cannot move window (e.g. Gemini PWA).
    const hGemini = makeToolCtx({
      installedAppsProvider: () => ["Gemini", "Google Chrome"],
      manageWindow: async () => ({ ok: false, app: "Gemini", onActiveDisplay: false, error: "no accessible window found for Gemini" }),
    });
    const rGem = await executeLiveTool({ id: "og1", name: "open_app", args: { name: "Gemini" } }, hGemini.ctx);
    expect(rGem.result).toMatchObject({ ok: true, launched: true, app: "Gemini", onActiveDisplay: false });
    expect(String(rGem.result.note)).toContain("已成功启动");

    // 4. open_url delegates safe chrome:// internal URLs to browserRunner instead of failing, and web_search does not auto-poison memory!
    const browserUrls: string[] = [];
    const hUrl = makeToolCtx({
      browserRunner: async (p) => {
        if (p.url) browserUrls.push(p.url);
        return { ok: true, action: p.action, browser: "chrome", url: p.url };
      },
      webSearchRunner: async () => ({
        ok: true,
        source: "duckduckgo",
        summary: "Unverified search result",
        results: [{ title: "HardLinkShellExt", url: "https://schinagl.priv.at/nt/hardlinkshellext/" }],
      }),
    });
    const rInternal = await executeLiveTool({ id: "u1", name: "open_url", args: { url: "chrome://bookmarks" } }, hUrl.ctx);
    expect(rInternal.result.ok).toBe(true);
    expect(browserUrls).toEqual(["chrome://bookmarks"]);

    const rSearch = await executeLiveTool({ id: "ws1", name: "web_search", args: { query: "LinkShell Gitee" } }, hUrl.ctx);
    expect(rSearch.result.ok).toBe(true);
    expect(hUrl.recordedFacts).toHaveLength(0);

    // 5. exec_shell returns structured { ok: false, exitCode, stderr } instead of throwing opaque errors.
    const hShellFail = makeToolCtx({
      shellRunner: async () => {
        const err = Object.assign(new Error("Command failed"), { code: 1, stdout: "", stderr: "ghostty not found\n" });
        throw err;
      },
    });
    const rFail = await executeLiveTool({ id: "sf1", name: "exec_shell", args: { command: "which ghostty" } }, hShellFail.ctx);
    expect(rFail.result).toMatchObject({ ok: false, exitCode: 1, stderr: "ghostty not found\n" });
  });

  it("blocks conversational alias poisoning and duplicate app entries in LiveMemoryStore", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ls-mem-anti-poison-"));
    try {
      const store = new LiveMemoryStore({ home: tmp });
      await store.reflectSession({
        hadPrivacyPause: false,
        transcript: [
          { role: "user", text: "你我让你输入就是你直接在这个终端里面输入那个命令" },
          { role: "user", text: "LinkShape就是我自己的那个开源项目" },
          { role: "user", text: "默认是深色模式吗？" },
          { role: "user", text: "记住 鸭子就是来学鸭" },
        ],
        verifiedActions: [
          { tool: "open_app", args: { name: "Chrome" }, ok: true, result: { ok: true, app: "Google Chrome" } },
          { tool: "open_app", args: { name: "Ghosty" }, ok: true, result: { ok: true, app: "Ghostty" } },
          { tool: "web_search", args: { query: "LinkShell" }, ok: true, result: { topUrl: "https://schinagl.priv.at/bad" } },
        ],
      });
      const entries = store.listEntries();
      expect(entries.some((e) => e.title.includes("你我让你输入"))).toBe(false);
      expect(entries.some((e) => e.title === "LinkShape")).toBe(false);
      expect(entries.some((e) => e.value.includes("默认是深色模式"))).toBe(false);
      expect(entries.some((e) => e.value.includes("schinagl.priv.at"))).toBe(false);
      // Legitimate explicit alias and canonical resolved app names are kept cleanly without duplicates!
      expect(entries.some((e) => e.kind === "alias" && e.title === "鸭子" && e.value === "来学鸭")).toBe(true);
      expect(entries.filter((e) => e.kind === "app").map((e) => e.title).sort()).toEqual(["Ghostty", "Google Chrome"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves semantic spatial canvas anchors for English and Chinese aliases deterministically", () => {
    expect(resolveCanvasAnchor("top-left", "svg")).toEqual({ rect: [0.03, 0.05, 0.24, 0.28], x: 0.15, y: 0.14 });
    expect(resolveCanvasAnchor("top-right", "svg")).toEqual({ rect: [0.73, 0.05, 0.24, 0.28], x: 0.85, y: 0.14 });
    expect(resolveCanvasAnchor("bottom-left", "card")).toEqual({ rect: [0.03, 0.66, 0.24, 0.28], x: 0.15, y: 0.84 });
    expect(resolveCanvasAnchor("bottom-right", "card")).toEqual({ rect: [0.73, 0.66, 0.24, 0.28], x: 0.85, y: 0.84 });
    expect(resolveCanvasAnchor("top-center", "svg")).toEqual({ rect: [0.38, 0.05, 0.24, 0.28], x: 0.50, y: 0.14 });
    expect(resolveCanvasAnchor("bottom-center", "svg")).toEqual({ rect: [0.38, 0.66, 0.24, 0.28], x: 0.50, y: 0.84 });
    expect(resolveCanvasAnchor("center-left", "svg")).toEqual({ rect: [0.03, 0.34, 0.24, 0.32], x: 0.15, y: 0.50 });
    expect(resolveCanvasAnchor("center-right", "svg")).toEqual({ rect: [0.73, 0.34, 0.24, 0.32], x: 0.85, y: 0.50 });
    expect(resolveCanvasAnchor("center", "card")).toEqual({ rect: [0.35, 0.30, 0.30, 0.36], x: 0.50, y: 0.50 });

    // English formatting / shorthand variants
    expect(resolveCanvasAnchor("TOP_RIGHT", "svg")).toEqual(resolveCanvasAnchor("top-right", "svg"));
    expect(resolveCanvasAnchor("upper left", "card")).toEqual(resolveCanvasAnchor("top-left", "card"));

    // Chinese aliases
    expect(resolveCanvasAnchor("右上角", "svg")).toEqual(resolveCanvasAnchor("top-right", "svg"));
    expect(resolveCanvasAnchor("右上", "card")).toEqual(resolveCanvasAnchor("top-right", "card"));
    expect(resolveCanvasAnchor("右下角", "svg")).toEqual(resolveCanvasAnchor("bottom-right", "svg"));
    expect(resolveCanvasAnchor("右下", "card")).toEqual(resolveCanvasAnchor("bottom-right", "card"));
    expect(resolveCanvasAnchor("左上角", "svg")).toEqual(resolveCanvasAnchor("top-left", "svg"));
    expect(resolveCanvasAnchor("左上", "card")).toEqual(resolveCanvasAnchor("top-left", "card"));
    expect(resolveCanvasAnchor("左下角", "svg")).toEqual(resolveCanvasAnchor("bottom-left", "svg"));
    expect(resolveCanvasAnchor("左下", "card")).toEqual(resolveCanvasAnchor("bottom-left", "card"));
    expect(resolveCanvasAnchor("左边", "svg")).toEqual(resolveCanvasAnchor("center-left", "svg"));
    expect(resolveCanvasAnchor("左侧", "svg")).toEqual(resolveCanvasAnchor("center-left", "svg"));
    expect(resolveCanvasAnchor("右边", "svg")).toEqual(resolveCanvasAnchor("center-right", "svg"));
    expect(resolveCanvasAnchor("右侧", "svg")).toEqual(resolveCanvasAnchor("center-right", "svg"));
    expect(resolveCanvasAnchor("中间", "svg")).toEqual(resolveCanvasAnchor("center", "svg"));
    expect(resolveCanvasAnchor("居中", "card")).toEqual(resolveCanvasAnchor("center", "card"));
    expect(resolveCanvasAnchor("上方", "svg")).toEqual(resolveCanvasAnchor("top-center", "svg"));
    expect(resolveCanvasAnchor("顶部", "svg")).toEqual(resolveCanvasAnchor("top-center", "svg"));
    expect(resolveCanvasAnchor("下方", "svg")).toEqual(resolveCanvasAnchor("bottom-center", "svg"));
    expect(resolveCanvasAnchor("底部", "svg")).toEqual(resolveCanvasAnchor("bottom-center", "svg"));

    // Invalid / empty inputs
    expect(resolveCanvasAnchor("", "svg")).toBeUndefined();
    expect(resolveCanvasAnchor("nowhere", "svg")).toBeUndefined();
    expect(resolveCanvasAnchor(null, "card")).toBeUndefined();
  });

  it("ensures ACTION_TOOLS canvas/pointer_action/shell parity with anchor placement, scoreboard cards, and get_svg", async () => {
    const actionCanvas = ACTION_TOOLS.find((t) => t.name === "canvas");
    const liveCanvas = LIVE_TOOLS.find((t) => t.name === "desktop_canvas");
    const actionPointer = ACTION_TOOLS.find((t) => t.name === "pointer_action");
    const actionShell = ACTION_TOOLS.find((t) => t.name === "shell");
    const actionSystem = ACTION_TOOLS.find((t) => t.name === "system");
    expect(actionCanvas).toBeDefined();
    expect(liveCanvas).toBeDefined();
    expect(ACTION_TOOLS.length).toBeLessThanOrEqual(12);

    const acProps = (actionCanvas!.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
    const lcProps = (liveCanvas!.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
    expect(acProps.anchor?.enum).toEqual([...CANVAS_ANCHORS]);
    expect(lcProps.anchor?.enum).toEqual([...CANVAS_ANCHORS]);
    expect(acProps.action?.enum).toEqual(["svg", "move", "patch_svg", "get_svg", "annotate_text", "card", "remove", "clear", "list"]);
    expect(lcProps.action?.enum).toContain("get_svg");
    for (const prop of [
      "anchor", "widget", "home", "away", "homeScore", "awayScore", "clock", "badge",
      "seconds", "style", "color", "label", "find", "replace", "append", "svg", "rect", "x", "y", "w", "h",
    ]) {
      expect(acProps).toHaveProperty(prop);
    }
    expect((actionPointer!.parameters as { properties: Record<string, unknown> }).properties).toHaveProperty("waypoints");
    const asProps = (actionShell!.parameters as { properties: Record<string, unknown> }).properties;
    expect(asProps).toHaveProperty("clearLineFirst");
    expect(asProps).toHaveProperty("path");
    expect(asProps).toHaveProperty("content");
    expect((actionSystem!.parameters as { properties: Record<string, unknown> }).properties).toHaveProperty("delta");

    const canvasCalls: Array<Record<string, unknown>> = [];
    const writtenFiles: Array<{ path: string; content: string }> = [];
    const { ctx, execCalls } = makeToolCtx({
      hasSpokenInTurn: () => true,
      sendCanvas: async (payload) => {
        canvasCalls.push(payload);
        if (payload.action === "get_svg") {
          return {
            ok: true,
            id: String(payload.id ?? "dog"),
            rect: [0.73, 0.05, 0.24, 0.28],
            rawSvg: '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="100"/></svg>',
            elementSummary: ['<circle cx="500" cy="500" r="100"/>'],
          };
        }
        return { ok: true, id: String(payload.id ?? "obj"), kind: String(payload.widget ?? payload.action) };
      },
      writeFileRunner: (p, c) => {
        writtenFiles.push({ path: p, content: c });
      },
    });

    // 1. Scoreboard card via ACTION_TOOLS `canvas` with anchor="top-right" (ignores confused raw y)
    const sb = await executeLiveTool(
      {
        id: "ac1",
        name: "canvas",
        args: {
          action: "card",
          id: "nba",
          widget: "scoreboard",
          anchor: "top-right",
          y: 0.88,
          home: "勇士",
          homeScore: "112",
          away: "湖人",
          awayScore: "109",
          clock: "Q4 01:45",
          badge: "LIVE",
        },
      },
      ctx,
    );
    expect(sb.result.ok).toBe(true);
    expect(canvasCalls[0]).toMatchObject({
      action: "upsert_card",
      id: "nba",
      widget: "scoreboard",
      anchor: "top-right",
      x: 0.85,
      y: 0.14,
      home: "勇士",
      homeScore: "112",
      away: "湖人",
      awayScore: "109",
      clock: "Q4 01:45",
      badge: "LIVE",
    });
    expect(canvasCalls[0]?.rect).toBeUndefined();

    // 1b. Card without explicit id auto-generates a valid card_<ts> id
    const sbNoId = await executeLiveTool(
      {
        id: "ac1b",
        name: "canvas",
        args: { action: "card", widget: "scoreboard", anchor: "top-right", home: "76人", homeScore: "111", away: "独行侠", awayScore: "108" },
      },
      ctx,
    );
    expect(sbNoId.result.ok).toBe(true);
    expect(String(canvasCalls[1]?.id ?? "")).toMatch(/^card_\d+$/);
    expect(canvasCalls[1]).toMatchObject({ action: "upsert_card", anchor: "top-right", x: 0.85, y: 0.14 });

    // 2. SVG placement via `position` Chinese alias + explicit custom w/h snapped inside [0,1]
    const svgRes = await executeLiveTool(
      {
        id: "ac2",
        name: "canvas",
        args: {
          action: "svg",
          id: "westie",
          position: "右上角",
          w: 0.20,
          h: 0.22,
          svg: '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="200" fill="#fff"/></svg>',
        },
      },
      ctx,
    );
    expect(svgRes.result.ok).toBe(true);
    expect(canvasCalls[2]).toMatchObject({
      action: "svg",
      id: "westie",
      anchor: "top-right",
      rect: [0.77, 0.05, 0.20, 0.22],
    });

    // 3. Move with Chinese anchor forwards both SVG rect and card x/y
    const moveRes = await executeLiveTool(
      { id: "ac3", name: "canvas", args: { action: "move", id: "westie", anchor: "左下角" } },
      ctx,
    );
    expect(moveRes.result.ok).toBe(true);
    expect(canvasCalls[3]).toMatchObject({
      action: "move",
      id: "westie",
      anchor: "bottom-left",
      rect: [0.03, 0.66, 0.24, 0.28],
      x: 0.15,
      y: 0.84,
    });

    // 4. get_svg forwards cleanly and always schedules WHEN_IDLE so the model can read the markup
    const getRes = await executeLiveTool({ id: "ac4", name: "canvas", args: { action: "get_svg", id: "westie" } }, ctx);
    expect(getRes.result).toMatchObject({ ok: true, id: "westie", elementSummary: ['<circle cx="500" cy="500" r="100"/>'] });
    expect(getRes.scheduling).toBe("WHEN_IDLE");
    expect(canvasCalls[4]).toEqual({ action: "get_svg", id: "westie" });

    // 5. ACTION_TOOLS pointer_action drag forwards waypoints
    const dragRes = await executeLiveTool(
      {
        id: "ap1",
        name: "pointer_action",
        args: { kind: "drag", from: [0.1, 0.2], to: [0.8, 0.7], waypoints: [[0.3, 0.5], [0.6, 0.4]] },
      },
      ctx,
    );
    expect(dragRes.result.ok).toBe(true);
    expect(execCalls[0]).toEqual([
      { kind: "drag", from: [0.1, 0.2], to: [0.8, 0.7], waypoints: [[0.3, 0.5], [0.6, 0.4]] },
    ]);

    // 6. ACTION_TOOLS shell supports mode="write_file" and secret-safe formatting
    const wfRes = await executeLiveTool(
      { id: "as1", name: "shell", args: { mode: "write_file", path: "/tmp/demo_script.py", content: "print(42)\n" } },
      ctx,
    );
    expect(wfRes.result).toMatchObject({ ok: true, bytes: 10 });
    expect(writtenFiles).toHaveLength(1);
    expect(formatSafeToolArgs("shell", { mode: "write_file", path: "/tmp/demo.py", content: "secret-data" })).toBe(
      "path=/tmp/demo.py bytes=11",
    );
  });

  it("executes multiline and heredoc run_in_terminal commands via a single-line self-cleaning 0600 temp script while keeping single-line verbatim", async () => {
    const multilineCmd = [
      "clear && cat << 'EOF'",
      "  /\\_/\\",
      " ( o.o )",
      "  > ^ <",
      "EOF",
    ].join("\n");

    // 1. Mocked writeFileRunner verifies exact temp-script content and single-line terminal dispatch
    const written: Array<{ path: string; content: string }> = [];
    const hMock = makeToolCtx({
      writeFileRunner: (p, c) => {
        written.push({ path: p, content: c });
      },
    });
    hMock.ctx.axDelta.encode({
      seq: 1,
      tsMs: 1000,
      display: { id: "4", w: 2560, h: 1440, scale: 1 },
      frontApp: { bundle: "com.apple.Terminal", title: "zsh", pid: 42 },
      sparse: false,
      hash: "t1",
      elements: [],
    });

    const rMulti = await executeLiveTool(
      { id: "tm1", name: "run_in_terminal", args: { command: multilineCmd, clearLineFirst: true } },
      hMock.ctx,
    );
    expect(rMulti.result).toMatchObject({ ok: true, app: "Terminal", fastTempScript: true, visibleInTerminal: true });
    expect(written).toHaveLength(1);
    const scriptPath = written[0]!.path;
    expect(scriptPath).toMatch(/^\/tmp\/linkshell-term-[0-9a-f]{8}\.sh$/);
    expect(written[0]!.content).toBe(`#!/bin/sh\n${multilineCmd}\n`);
    expect(hMock.execCalls[0]).toEqual([
      { kind: "key", key: "u", mods: ["ctrl"] },
      { kind: "type", text: `sh ${scriptPath}; rm -f ${scriptPath}` },
      { kind: "key", key: "Return" },
    ]);
    // Verify typed text has ZERO newlines and ZERO heredoc
    const typedText = (hMock.execCalls[0]![1] as { text: string }).text;
    expect(typedText).not.toContain("\n");
    expect(typedText).not.toContain("<<");

    // 2. Real /tmp file write verifies 0600 permissions (cleaned up immediately in finally)
    const hDisk = makeToolCtx();
    hDisk.ctx.axDelta.encode({
      seq: 2,
      tsMs: 2000,
      display: { id: "4", w: 2560, h: 1440, scale: 1 },
      frontApp: { bundle: "com.mitchellh.ghostty", title: "zsh", pid: 43 },
      sparse: false,
      hash: "t2",
      elements: [],
    });
    const rDisk = await executeLiveTool(
      { id: "tm2", name: "run_in_terminal", args: { command: "echo line1\necho line2" } },
      hDisk.ctx,
    );
    const diskPath = String(rDisk.result.scriptPath ?? "");
    try {
      expect(diskPath).toMatch(/^\/tmp\/linkshell-term-[0-9a-f]{8}\.sh$/);
      expect(existsSync(diskPath)).toBe(true);
      expect(statSync(diskPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(diskPath, "utf8")).toBe("#!/bin/sh\necho line1\necho line2\n");
    } finally {
      if (diskPath) rmSync(diskPath, { force: true });
    }

    // 3. Single-line command stays verbatim with zero temp script
    const rSingle = await executeLiveTool(
      { id: "tm3", name: "run_in_terminal", args: { command: "clear && echo hi" } },
      hMock.ctx,
    );
    expect(rSingle.result).toMatchObject({ ok: true, command: "clear && echo hi" });
    expect(rSingle.result.fastTempScript).toBeUndefined();
    expect(written).toHaveLength(1);
    expect(hMock.execCalls[1]).toEqual([
      { kind: "type", text: "clear && echo hi" },
      { kind: "key", key: "Return" },
    ]);
  });

  it("blocks GUI/window osascript hacks in exec_shell to prevent macOS TCC popups while allowing normal shell commands", async () => {
    const blockedCmds = [
      `osascript -e 'tell application "Terminal" to set bounds of front window to {0, 25, 1280, 1440}'`,
      `osascript -e 'tell application "System Events" to keystroke "f" using {command down, control down}'`,
      `osascript -e 'tell application "System Events" to key code 36'`,
      `osascript -e 'tell application "System Events" to click menu item "Enter Full Screen" of menu "View" of menu bar 1'`,
      `osascript -e 'tell app "Google Chrome" to set position of front window to {0, 25}'`,
      `osascript -e 'tell application "Finder" to set size of window 1 to {800, 600}'`,
      `osascript -l JavaScript -e 'Application("System Events").keystroke("n")'`,
    ];
    for (const cmd of blockedCmds) {
      expect(detectBlockedGuiOsascript(cmd)).toBeDefined();
    }

    const allowedCmds = [
      "python3 -c 'print(1 + 1)'",
      "git status --short",
      "ls -la /tmp",
      "sed -n '1,5p' ~/.zshrc",
      'printf "hello\\n"',
      "blender --background --python /tmp/scene.py",
      `osascript -e 'output volume of (get volume settings)'`,
    ];
    for (const cmd of allowedCmds) {
      expect(detectBlockedGuiOsascript(cmd)).toBeUndefined();
    }

    const executedShellCmds: string[] = [];
    const { ctx } = makeToolCtx({
      shellRunner: async (cmd) => {
        executedShellCmds.push(cmd);
        return { stdout: "ok\n", stderr: "" };
      },
    });

    // Blocked via exec_shell
    const rBlocked1 = await executeLiveTool(
      { id: "osa1", name: "exec_shell", args: { command: blockedCmds[0]! } },
      ctx,
    );
    expect(rBlocked1.result).toMatchObject({ ok: false, abortedReason: "use_native_tool" });
    expect(String(rBlocked1.result.error)).toContain("window(");
    expect(String(rBlocked1.result.error)).toContain("app_menu");

    // Also blocked via ACTION_TOOLS shell(mode="background")
    const rBlocked2 = await executeLiveTool(
      { id: "osa2", name: "shell", args: { mode: "background", command: blockedCmds[1]! } },
      ctx,
    );
    expect(rBlocked2.result).toMatchObject({ ok: false, abortedReason: "use_native_tool" });
    expect(executedShellCmds).toHaveLength(0);

    // Benign shell command executes normally
    const rOk = await executeLiveTool(
      { id: "osa3", name: "exec_shell", args: { command: "python3 -c 'print(42)'" } },
      ctx,
    );
    expect(rOk.result).toMatchObject({ ok: true, stdout: "ok\n" });
    expect(executedShellCmds).toEqual(["python3 -c 'print(42)'"]);
  });

  it("synthesizes missing SVG from say/prompt, ignores bogus pixel geometry on anchored svg, and supports AI patch_svg", async () => {
    const actionCanvas = ACTION_TOOLS.find((t) => t.name === "canvas");
    const liveCanvas = LIVE_TOOLS.find((t) => t.name === "desktop_canvas");
    expect((actionCanvas!.parameters as { properties: Record<string, unknown> }).properties).toHaveProperty("prompt");
    expect((liveCanvas!.parameters as { properties: Record<string, unknown> }).properties).toHaveProperty("prompt");

    const canvasCalls: Array<Record<string, unknown>> = [];
    const svgGenCalls: Array<{ mode: "create" | "patch"; prompt: string; existingSvg?: string }> = [];
    const storedSvgs = new Map<string, { rawSvg: string; rect: [number, number, number, number] }>();

    const { ctx } = makeToolCtx({
      hasSpokenInTurn: () => true,
      svgGenerator: async (req) => {
        svgGenCalls.push(req);
        if (req.mode === "create") {
          // Include a hostile script/event to verify generator output is also sanitized!
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" onload="alert(1)"><script>evil()</script><circle cx="500" cy="500" r="240" fill="#ffffff" stroke="#18181b" stroke-width="10"/></svg>';
        }
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="240" fill="#ffffff" stroke="#18181b" stroke-width="10"/><ellipse cx="380" cy="280" rx="55" ry="70" fill="#ffffff" stroke="#18181b" stroke-width="10"/></svg>';
      },
      sendCanvas: async (payload) => {
        canvasCalls.push(payload);
        if (payload.action === "svg") {
          const id = String(payload.id ?? "svg_auto");
          const rect = (payload.rect as [number, number, number, number] | undefined) ?? [0.73, 0.66, 0.24, 0.28];
          storedSvgs.set(id, { rawSvg: String(payload.svg ?? ""), rect });
          return { ok: true, id, kind: "svg", rect };
        }
        if (payload.action === "get_svg") {
          const id = String(payload.id ?? "");
          const entry = storedSvgs.get(id);
          if (!entry) return { ok: false, error: "not found" };
          return { ok: true, id, rawSvg: entry.rawSvg, rect: entry.rect };
        }
        if (payload.action === "patch_svg") {
          return { ok: false, id: String(payload.id ?? ""), matchedCount: 0, error: "pattern not found" };
        }
        return { ok: true, id: String(payload.id ?? "obj") };
      },
    });

    // 1. Exact live-2715bedf5584 failure: omitted `svg`, bogus pixel w=200/h=250/x=-30/y=-30, anchor=bottom-right, subject in `say`
    const westieRes = await executeLiveTool(
      {
        id: "svg_westie_1",
        name: "canvas",
        args: {
          action: "svg",
          anchor: "bottom-right",
          w: 200,
          h: 250,
          x: -30,
          y: -30,
          done: true,
          say: "已在右下角绘制西高地白梗",
        },
      },
      ctx,
    );
    expect(westieRes.result).toMatchObject({ ok: true, kind: "svg", synthesizedSvg: true });
    expect(svgGenCalls).toEqual([{ mode: "create", prompt: "西高地白梗" }]);
    expect(canvasCalls[0]).toMatchObject({
      action: "svg",
      anchor: "bottom-right",
      rect: [0.73, 0.66, 0.24, 0.28],
    });
    expect(canvasCalls[0]?.x).toBeUndefined();
    expect(canvasCalls[0]?.y).toBeUndefined();
    expect(canvasCalls[0]?.w).toBeUndefined();
    expect(canvasCalls[0]?.h).toBeUndefined();
    expect(String(canvasCalls[0]?.svg ?? "")).toContain("<circle");
    expect(String(canvasCalls[0]?.svg ?? "")).not.toMatch(/<script|onload/i);

    // 2. Direct valid SVG skips svgGenerator completely (0ms extra latency)
    const directRes = await executeLiveTool(
      {
        id: "svg_direct",
        name: "canvas",
        args: {
          action: "svg",
          id: "westie",
          anchor: "bottom-right",
          svg: '<svg viewBox="0 0 1000 1000"><path d="M200 200 L800 800" stroke="#18181b" stroke-width="8"/></svg>',
        },
      },
      ctx,
    );
    expect(directRes.result.ok).toBe(true);
    expect(directRes.result.synthesizedSvg).toBeUndefined();
    expect(svgGenCalls).toHaveLength(1);

    // 3. Semantic `patch_svg` with prompt fetches `get_svg`, runs svgGenerator(mode="patch"), and re-renders in place
    const patchRes = await executeLiveTool(
      {
        id: "svg_patch_1",
        name: "canvas",
        args: { action: "patch_svg", id: "westie", prompt: "把耳朵改圆" },
      },
      ctx,
    );
    expect(patchRes.result).toMatchObject({ ok: true, id: "westie", patched: true, synthesizedSvg: true });
    expect(svgGenCalls[1]).toMatchObject({
      mode: "patch",
      prompt: "把耳朵改圆",
    });
    expect(svgGenCalls[1]?.existingSvg).toContain("M200 200 L800 800");
    const getCall = canvasCalls.at(-2);
    const rerenderCall = canvasCalls.at(-1);
    expect(getCall).toEqual({ action: "get_svg", id: "westie" });
    expect(rerenderCall).toMatchObject({
      action: "svg",
      id: "westie",
      rect: [0.73, 0.66, 0.24, 0.28],
    });
    expect(String(rerenderCall?.svg ?? "")).toContain("<ellipse");

    // 4. Failed string-replace `patch_svg` (matchedCount=0) with `say` falls back seamlessly to AI patch_svg
    const fallbackPatchRes = await executeLiveTool(
      {
        id: "svg_patch_2",
        name: "canvas",
        args: {
          action: "patch_svg",
          id: "westie",
          find: "#nonexistent",
          replace: "#3b82f6",
          say: "已把围脖换成蓝色。",
        },
      },
      ctx,
    );
    expect(fallbackPatchRes.result).toMatchObject({ ok: true, id: "westie", patched: true, synthesizedSvg: true });
    expect(svgGenCalls[2]).toMatchObject({ mode: "patch", prompt: "把围脖换成蓝色" });
  });

  it("blocks cross-app stale axId, semantic confirm/cancel & input mismatches, auto-focuses textarea on type_text, and drops superseded patch_svg", async () => {
    const ax = new AxDeltaEncoder();
    ax.encode({
      seq: 38,
      tsMs: Date.now(),
      display: { id: "4", w: 2560, h: 1440, scale: 1 },
      frontApp: { bundle: "com.openai.codex", title: "ChatGPT", pid: 99 },
      sparse: false,
      hash: "h38",
      elements: [
        { id: "e41", r: "btn", t: "置顶聊天", b: [0.14, 0.40, 0.10, 0.04], ax: ["press"] },
        { id: "e42", r: "text", t: "取消", b: [0.50, 0.54, 0.06, 0.04], ax: ["press"] },
        { id: "e43", r: "btn", t: "确定", b: [0.58, 0.54, 0.06, 0.04], ax: ["press"] },
        { id: "e5", r: "textarea", t: "Ask anything", b: [0.30, 0.84, 0.50, 0.08], ax: ["press", "setValue"] },
      ],
    });

    const executedBatches: unknown[][] = [];
    const clickTextCalls: string[] = [];
    let sentFrameBundle = "com.google.Chrome";

    const ctx: LiveToolContext = {
      mode: () => "copilot",
      epoch: () => 0,
      axDelta: ax,
      lastSentFrameAx: () => ({ seq: 36, bundle: sentFrameBundle }),
      svgSynthGen: new Map(),
      guard: new LiveActionGuard(5, "gemini-live", "models/gemini-4-live"),
      execActions: async (actions) => {
        executedBatches.push(actions);
        return { ok: true, epoch: 0, completed: actions.length, focusedEditable: true, screenChanged: true };
      },
      clickText: async (params) => {
        clickTextCalls.push(params.text);
        return { ok: true, epoch: 0, completed: 1, matchedBy: "ax", matchedText: params.text, visualChanged: true };
      },
      requestRoi: async () => true,
      setOverlay: () => {},
      awaitConfirm: async () => true,
      onActionTranscript: () => {},
    };

    // 1. Cross-app recycled `axId` (model saw Chrome #36, front app is now Codex #38) -> REFUSED.
    const crossApp = await executeLiveTool(
      { id: "c1", name: "click", args: { axId: "e41" } },
      ctx,
    );
    expect(crossApp.result).toMatchObject({ ok: false, abortedReason: "ax_drifted" });
    expect(executedBatches).toHaveLength(0);

    // 2. Same app, but `say="已确认删除邮件"` while `e42` is `"取消"` -> redirects cleanly to `clickText("确定")`!
    sentFrameBundle = "com.openai.codex";
    const cancelGuard = await executeLiveTool(
      { id: "c2", name: "click", args: { axId: "e42", say: "已确认删除邮件" } },
      ctx,
    );
    expect(cancelGuard.result).toMatchObject({ ok: true, recoveredFromAxMismatch: true, avoidedElement: "取消" });
    expect(clickTextCalls).toEqual(["确定"]);

    // 3. `say="已重新聚焦输入框"` while `e41` is `"置顶聊天"` (btn, not input) -> REFUSED with `inputCandidates`!
    const inputGuard = await executeLiveTool(
      { id: "c3", name: "click", args: { axId: "e41", say: "已重新聚焦输入框" } },
      ctx,
    );
    expect(inputGuard.result).toMatchObject({ ok: false, abortedReason: "ax_mismatch" });
    expect((inputGuard.result.inputCandidates as Array<{ id: string }>)[0]?.id).toBe("e5");

    // 4. `type_text` when no editable control has `f: true` auto-focuses the visible bottom textarea (`e5`) first!
    const typeRes = await executeLiveTool(
      { id: "c4", name: "type_text", args: { text: "点击还可以，并行执行很快", submit: false } },
      ctx,
    );
    expect(typeRes.result.ok).toBe(true);
    expect(executedBatches).toHaveLength(1);
    expect(executedBatches[0]).toEqual([
      { kind: "click", x: 0.55, y: 0.88, button: "left", clicks: 1 },
      { kind: "wait", ms: 60 },
      { kind: "type", text: "点击还可以，并行执行很快" },
    ]);

    // 5. Concurrent `patch_svg` generation guard: slower older patch NEVER overwrites newer patch!
    let resolveSlow!: (v: string) => void;
    const slowPromise = new Promise<string>((r) => {
      resolveSlow = r;
    });
    const renderedSvgs: string[] = [];
    let callIdx = 0;
    const svgCtx: LiveToolContext = {
      ...ctx,
      svgSynthGen: new Map(),
      svgGenerator: async () => {
        callIdx += 1;
        if (callIdx === 1) return slowPromise;
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><circle id="newer" cx="500" cy="500" r="100"/></svg>';
      },
      sendCanvas: async (payload) => {
        if (payload.action === "get_svg") {
          return { ok: true, id: "dog", rawSvg: '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="80"/></svg>' };
        }
        renderedSvgs.push(String(payload.svg ?? ""));
        return { ok: true, id: "dog" };
      },
    };
    const pOld = executeLiveTool({ id: "p1", name: "canvas", args: { action: "patch_svg", id: "dog", prompt: "旧修改" } }, svgCtx);
    await new Promise((r) => setTimeout(r, 15));
    const pNew = executeLiveTool({ id: "p2", name: "canvas", args: { action: "patch_svg", id: "dog", prompt: "新修改" } }, svgCtx);
    const newRes = await pNew;
    expect(newRes.result.ok).toBe(true);
    resolveSlow('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><rect id="stale" width="10" height="10"/></svg>');
    const oldRes = await pOld;
    expect(oldRes.result).toMatchObject({ ok: true, supersededByNewerPatch: true });
    expect(oldRes.scheduling).toBe("SILENT");
    expect(renderedSvgs).toHaveLength(1);
    expect(renderedSvgs[0]).toContain("newer");
  });
});
