import { describe, expect, it, vi } from "vitest";
import {
  executeBrowserAction,
  isReadOnlyBrowserAction,
  isSafeBrowserInternalUrl,
  normalizeBrowserName,
  redactBrowserUrl,
  type BrowserRunners,
} from "../src/live/browser.js";
import {
  executeSystemSkill,
  isReadOnlySystemSkill,
  type SystemSkillRunners,
} from "../src/live/system-skills.js";

function extractScriptAndArgv(osaArgs: string[]): { script: string; argv: string[] } {
  const eIdx = osaArgs.indexOf("-e");
  const dashIdx = osaArgs.indexOf("--");
  expect(eIdx).toBeGreaterThanOrEqual(0);
  expect(dashIdx).toBeGreaterThan(eIdx + 1);
  return {
    script: osaArgs[eIdx + 1]!,
    argv: osaArgs.slice(dashIdx + 1),
  };
}

describe("redactBrowserUrl & helpers", () => {
  it("redacts sensitive query parameters, camelCase keys, OAuth fragments, basic auth, and secret values", () => {
    expect(
      redactBrowserUrl(
        "https://app.example.com/callback?q=linkshell&access_token=tok_live_12345&state=xyz&page=2&apiKey=secret_999",
      ),
    ).toBe("https://app.example.com/callback?q=linkshell&access_token=REDACTED&state=REDACTED&page=2&apiKey=REDACTED");

    // Secret-shaped values under benign parameter names (JWT / API keys)
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_payload_abc";
    expect(redactBrowserUrl(`https://docs.example.com/?ref=${jwt}&tab=overview`)).toBe(
      "https://docs.example.com/?ref=REDACTED&tab=overview",
    );
    expect(redactBrowserUrl("https://api.example.com/?v=sk-proj-abcdefghijklmnop1234&lang=zh")).toBe(
      "https://api.example.com/?v=REDACTED&lang=zh",
    );

    // OAuth hash fragment & SPA hash-router query
    expect(redactBrowserUrl("https://app.example.com/#access_token=abc123&token_type=bearer&expires_in=3600")).toBe(
      "https://app.example.com/#access_token=REDACTED&token_type=REDACTED&expires_in=3600",
    );
    expect(redactBrowserUrl("https://spa.example.com/#/auth?id_token=my_id_tok&next=%2Fhome")).toBe(
      "https://spa.example.com/#/auth?id_token=REDACTED&next=%2Fhome",
    );

    // Basic auth password
    expect(redactBrowserUrl("https://alice:hunter2@internal.example.com/admin?sort=asc")).toBe(
      "https://alice:REDACTED@internal.example.com/admin?sort=asc",
    );

    // Malformed URL fallback (never throws)
    const malformed = "not a valid url?token=my_secret_value&q=safe";
    const redactedMalformed = redactBrowserUrl(malformed);
    expect(redactedMalformed).not.toContain("my_secret_value");
    expect(redactedMalformed).toContain("token=REDACTED");
  });

  it("normalizes browser aliases and classifies read-only actions accurately", () => {
    expect(normalizeBrowserName("Google Chrome")).toBe("chrome");
    expect(normalizeBrowserName("谷歌浏览器")).toBe("chrome");
    expect(normalizeBrowserName("Arc")).toBe("arc");
    expect(normalizeBrowserName("Brave Browser")).toBe("brave");
    expect(normalizeBrowserName("Safari")).toBe("safari");
    expect(normalizeBrowserName("Firefox")).toBeUndefined();

    expect(isReadOnlyBrowserAction({ action: "list_tabs" })).toBe(true);
    expect(isReadOnlyBrowserAction({ action: "read_page" })).toBe(true);
    expect(isReadOnlyBrowserAction({ action: "switch_tab" })).toBe(false);
    expect(isReadOnlyBrowserAction({ action: "close_tab" })).toBe(false);

    expect(isReadOnlySystemSkill({ action: "finder_selection" })).toBe(true);
    expect(isReadOnlySystemSkill({ action: "front_window_info" })).toBe(true);
    expect(isReadOnlySystemSkill({ action: "volume" })).toBe(true);
    expect(isReadOnlySystemSkill({ action: "volume", level: 40 })).toBe(false);
    expect(isReadOnlySystemSkill({ action: "appearance" })).toBe(true);
    expect(isReadOnlySystemSkill({ action: "appearance", mode: "dark" })).toBe(false);
    expect(isReadOnlySystemSkill({ action: "media", cmd: "play_pause" })).toBe(false);
    expect(isReadOnlySystemSkill({ action: "notify", message: "hi" })).toBe(false);
  });
});

describe("executeBrowserAction — CDP fast path & fallback", () => {
  it("uses CDP for list_tabs with 150ms probe timeout, 40-tab cap, and URL redaction", async () => {
    const rawTargets = Array.from({ length: 45 }, (_, i) => ({
      id: `target-${i + 1}`,
      type: "page",
      title: `Tab ${i + 1}`,
      url: `https://example.com/item/${i + 1}?session_id=sec_${i + 1}&q=ok`,
      webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/target-${i + 1}`,
    }));
    rawTargets.unshift({
      id: "devtools-1",
      type: "page",
      title: "DevTools",
      url: "devtools://devtools/bundled/inspector.html",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/devtools-1",
    });

    const cdpFetchJson = vi.fn(async (path: string, timeoutMs: number) => {
      expect(path).toBe("/json/list");
      expect(timeoutMs).toBe(150);
      return rawTargets;
    });
    const execOsa = vi.fn();

    const res = await executeBrowserAction(
      { action: "list_tabs", browser: "chrome" },
      { platform: "darwin", cdpFetchJson, execOsa },
    );

    expect(res.ok).toBe(true);
    expect(res.transport).toBe("cdp");
    expect(res.browser).toBe("chrome");
    expect(res.tabs).toHaveLength(40);
    expect(res.totalTabs).toBe(45);
    expect(res.truncated).toBe(true);
    expect(res.tabs?.[0]).toEqual({
      windowIndex: 1,
      tabIndex: 1,
      title: "Tab 1",
      url: "https://example.com/item/1?session_id=REDACTED&q=ok",
      active: true,
    });
    expect(res.tabs?.[1]?.active).toBe(false);
    expect(execOsa).not.toHaveBeenCalled();
  });

  it("handles switch_tab, read_page (with links + secret scrubbing), open_url, back/forward/reload, and close_tab over CDP", async () => {
    const targets = [
      {
        id: "t1",
        type: "page",
        title: "GitHub - LinkShell",
        url: "https://github.com/LiuTianjie/LinkShell?token=gh_secret",
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t1",
      },
      {
        id: "t2",
        type: "page",
        title: "Pricing Dashboard",
        url: "https://billing.example.com/plans?code=oauth_code_123",
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t2",
      },
      {
        id: "t3",
        type: "page",
        title: "Pricing Archive",
        url: "https://billing.example.com/archive",
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t3",
      },
    ];

    const cdpFetchJson = vi.fn(async (path: string, _timeoutMs: number, method?: "GET" | "PUT") => {
      if (path === "/json/list") return targets;
      if (path === "/json/activate/t2") return { text: "Target activated" };
      if (path.startsWith("/json/new?") && method === "PUT") {
        return { id: "t4", title: "Docs", url: "https://docs.example.com/?api_key=k123" };
      }
      if (path === "/json/close/t2") return { text: "Target is closing" };
      throw new Error(`unexpected CDP path: ${method ?? "GET"} ${path}`);
    });

    const cdpSendCommand = vi.fn(async (_wsUrl: string, method: string, _params: Record<string, unknown>) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              title: "GitHub - LinkShell",
              url: "https://github.com/LiuTianjie/LinkShell?access_token=leak123",
              excerpt: "Hello LinkShell! Bearer supersecrettoken12345 and sk-testsecretkey123456789",
              links: [
                { text: "Docs", url: "https://docs.example.com/?sig=abc999&q=start" },
                { text: "Issues", url: "https://github.com/LiuTianjie/LinkShell/issues" },
              ],
            }),
          },
        };
      }
      if (method === "Page.reload") return {};
      if (method === "Page.getNavigationHistory") {
        return {
          currentIndex: 1,
          entries: [
            { id: 10, title: "Home", url: "https://github.com/?token=old" },
            { id: 11, title: "LinkShell", url: "https://github.com/LiuTianjie/LinkShell" },
          ],
        };
      }
      if (method === "Page.navigateToHistoryEntry") return {};
      throw new Error(`unexpected CDP method: ${method}`);
    });

    const runners: BrowserRunners = { platform: "darwin", cdpFetchJson, cdpSendCommand };

    // switch_tab
    const sw = await executeBrowserAction({ action: "switch_tab", browser: "chrome", match: "pricing dashboard" }, runners);
    expect(sw.ok).toBe(true);
    expect(sw.transport).toBe("cdp");
    expect(sw.tab?.tabIndex).toBe(2);
    expect(sw.tab?.url).toBe("https://billing.example.com/plans?code=REDACTED");

    // read_page with links
    const rp = await executeBrowserAction({ action: "read_page", browser: "chrome", includeLinks: true }, runners);
    expect(rp.ok).toBe(true);
    expect(rp.url).toBe("https://github.com/LiuTianjie/LinkShell?access_token=REDACTED");
    expect(rp.excerpt).toContain("Hello LinkShell!");
    expect(rp.excerpt).not.toContain("supersecrettoken12345");
    expect(rp.excerpt).not.toContain("sk-testsecretkey123456789");
    expect(rp.links).toEqual([
      { text: "Docs", url: "https://docs.example.com/?sig=REDACTED&q=start" },
      { text: "Issues", url: "https://github.com/LiuTianjie/LinkShell/issues" },
    ]);

    // open_url
    const ou = await executeBrowserAction(
      { action: "open_url", browser: "chrome", url: "https://docs.example.com/?api_key=k123" },
      runners,
    );
    expect(ou.ok).toBe(true);
    expect(ou.url).toBe("https://docs.example.com/?api_key=REDACTED");

    // reload, back, forward boundary
    const rl = await executeBrowserAction({ action: "reload", browser: "chrome" }, runners);
    expect(rl.ok).toBe(true);

    const bk = await executeBrowserAction({ action: "back", browser: "chrome" }, runners);
    expect(bk.ok).toBe(true);
    expect(bk.title).toBe("Home");
    expect(bk.url).toBe("https://github.com/?token=REDACTED");

    const fw = await executeBrowserAction({ action: "forward", browser: "chrome" }, runners);
    expect(fw.ok).toBe(true);
    expect(fw.info).toContain("终点");

    // close_tab safe guard when multiple match: closes ONLY 1 and warns about others
    const cl = await executeBrowserAction({ action: "close_tab", browser: "chrome", match: "pricing" }, runners);
    expect(cl.ok).toBe(true);
    expect(cl.closed?.title).toBe("Pricing Dashboard");
    expect(cl.closed?.url).toBe("https://billing.example.com/plans?code=REDACTED");
    expect(cl.info).toContain("另有 1 个同类标签页保持打开");

    // close_tab explicit miss refuses to close active tab
    const clMiss = await executeBrowserAction({ action: "close_tab", browser: "chrome", match: "nonexistent" }, runners);
    expect(clMiss.ok).toBe(false);
    expect(clMiss.error).toContain("未找到");
  });

  it("falls back seamlessly from CDP failure to parameterized osascript JXA", async () => {
    const cdpFetchJson = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:9222");
    });
    const execOsa = vi.fn(async (args: string[], timeoutMs: number) => {
      expect(timeoutMs).toBe(3000);
      const { argv } = extractScriptAndArgv(args);
      expect(argv[0]).toBe("Google Chrome");
      expect(argv[1]).toBe("chromium");
      return {
        stdout: JSON.stringify({
          ok: true,
          totalTabs: 2,
          tabs: [
            { windowIndex: 1, tabIndex: 1, title: "Docs", url: "https://example.com/?token=secret1", active: true },
            { windowIndex: 1, tabIndex: 2, title: "Search", url: "https://google.com/search?q=dive", active: false },
          ],
        }),
        stderr: "",
      };
    });

    const res = await executeBrowserAction(
      { action: "list_tabs", browser: "chrome" },
      { platform: "darwin", cdpFetchJson, execOsa },
    );

    expect(cdpFetchJson).toHaveBeenCalledTimes(1);
    expect(execOsa).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.transport).toBe("osascript");
    expect(res.tabs?.[0]?.url).toBe("https://example.com/?token=REDACTED");
    expect(res.tabs?.[1]?.url).toBe("https://google.com/search?q=dive");
  });

  it("auto-detects frontmost Safari without probing Chrome CDP", async () => {
    const cdpFetchJson = vi.fn();
    let callCount = 0;
    const execOsa = vi.fn(async (args: string[]) => {
      callCount++;
      if (callCount === 1) {
        return {
          stdout: JSON.stringify({ frontmost: "safari", running: ["chrome", "safari"] }),
          stderr: "",
        };
      }
      const { argv } = extractScriptAndArgv(args);
      expect(argv[0]).toBe("Safari");
      expect(argv[1]).toBe("safari");
      return {
        stdout: JSON.stringify({
          ok: true,
          totalTabs: 1,
          tabs: [{ windowIndex: 1, tabIndex: 1, title: "Apple", url: "https://www.apple.com/", active: true }],
        }),
        stderr: "",
      };
    });

    const res = await executeBrowserAction(
      { action: "list_tabs" },
      { platform: "darwin", cdpFetchJson, execOsa },
    );

    expect(res.ok).toBe(true);
    expect(res.browser).toBe("safari");
    expect(res.transport).toBe("osascript");
    expect(cdpFetchJson).not.toHaveBeenCalled();
  });

  it("gracefully degrades read_page when JS-from-AppleEvents is disabled in Chrome", async () => {
    const cdpFetchJson = vi.fn(async () => {
      throw new Error("timeout");
    });
    const execOsa = vi.fn(async () => ({
      stdout: JSON.stringify({
        ok: true,
        title: "Internal Portal",
        url: "https://portal.example.com/?auth=topsecret",
        excerpt: "",
        jsDisabled: true,
        jsError: "Executing JavaScript through AppleScript is turned off.",
      }),
      stderr: "",
    }));

    const res = await executeBrowserAction(
      { action: "read_page", browser: "chrome", includeLinks: true },
      { platform: "darwin", cdpFetchJson, execOsa },
    );

    expect(res.ok).toBe(true);
    expect(res.jsDisabled).toBe(true);
    expect(res.title).toBe("Internal Portal");
    expect(res.url).toBe("https://portal.example.com/?auth=REDACTED");
    expect(res.excerpt).toBe("");
    expect(res.info).toContain("JavaScript");
  });

  it("prevents shell/AppleScript injection via strict argv parameterization and rejects unsafe URL schemes", async () => {
    const payload = `"; do shell script "rm -rf /"; // $(whoami) \`id\``;
    const cdpFetchJson = vi.fn(async () => {
      throw new Error("no cdp");
    });
    const execOsa = vi.fn(async (args: string[]) => {
      const { script, argv } = extractScriptAndArgv(args);
      // Script body MUST remain static and NEVER contain the untrusted payload!
      expect(script).not.toContain(payload);
      expect(script).not.toContain("rm -rf");
      expect(script).not.toContain("$(whoami)");
      expect(argv).toContain(payload);
      return {
        stdout: JSON.stringify({
          ok: true,
          tab: { windowIndex: 1, tabIndex: 2, title: "Safe Tab", url: "https://safe.example.com/", active: true },
        }),
        stderr: "",
      };
    });

    const sw = await executeBrowserAction(
      { action: "switch_tab", browser: "arc", match: payload },
      { platform: "darwin", cdpFetchJson, execOsa },
    );
    expect(sw.ok).toBe(true);
    expect(sw.browser).toBe("arc");

    // Dangerous schemes rejected before touching CDP or osascript
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "https://example.com/\r\nInjected",
    ]) {
      const res = await executeBrowserAction(
        { action: "open_url", browser: "safari", url: badUrl },
        { platform: "darwin", execOsa: vi.fn() },
      );
      expect(res.ok).toBe(false);
    }
  });

  it("supports osascript open_url, back, forward, reload, close_tab and rejects non-macOS cleanly", async () => {
    const nonMac = await executeBrowserAction({ action: "list_tabs" }, { platform: "linux" });
    expect(nonMac.ok).toBe(false);
    expect(nonMac.error).toContain("macOS");

    const cdpFetchJson = vi.fn(async () => {
      throw new Error("no cdp");
    });
    const execOsa = vi.fn(async (args: string[]) => {
      const { argv } = extractScriptAndArgv(args);
      if (argv[2] === "https://itool.tech/?secret=xyz") {
        return { stdout: JSON.stringify({ ok: true, url: argv[2], reusedWindow: true }), stderr: "" };
      }
      if (argv[2] === "close_tab") {
        return {
          stdout: JSON.stringify({
            ok: true,
            closed: { title: "Old Tab", url: "https://old.example.com/?token=t1", windowIndex: 1, tabIndex: 3 },
            remainingInWindow: 2,
            extraMatches: 0,
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, title: "Current", url: "https://itool.tech/" }), stderr: "" };
    });

    const runners: BrowserRunners = { platform: "darwin", cdpFetchJson, execOsa };

    const opened = await executeBrowserAction(
      { action: "open_url", browser: "brave", url: "https://itool.tech/?secret=xyz" },
      runners,
    );
    expect(opened.ok).toBe(true);
    expect(opened.url).toBe("https://itool.tech/?secret=REDACTED");
    expect(opened.info).toContain("现有浏览器窗口");

    const back = await executeBrowserAction({ action: "back", browser: "brave" }, runners);
    expect(back.ok).toBe(true);

    const fwd = await executeBrowserAction({ action: "forward", browser: "brave" }, runners);
    expect(fwd.ok).toBe(true);

    const reload = await executeBrowserAction({ action: "reload", browser: "brave" }, runners);
    expect(reload.ok).toBe(true);

    const closed = await executeBrowserAction({ action: "close_tab", browser: "brave", tabIndex: 3 }, runners);
    expect(closed.ok).toBe(true);
    expect(closed.closed).toEqual({
      title: "Old Tab",
      url: "https://old.example.com/?token=REDACTED",
      windowIndex: 1,
      tabIndex: 3,
    });
    expect(closed.info).toContain("剩余 2 个标签页");

    // new_tab & atomic close_other_tabs(openBlankFirst=true) route cleanly via JXA & allow chrome://newtab
    const execOsaAtomic = vi.fn(async (args: string[]) => {
      const { argv } = extractScriptAndArgv(args);
      if (argv[2] === "new_tab") {
        return { stdout: JSON.stringify({ ok: true, url: argv[3] || "chrome://newtab", title: "New Tab" }), stderr: "" };
      }
      if (argv[2] === "close_other_tabs") {
        expect(argv[3]).toBe("1");
        return {
          stdout: JSON.stringify({ ok: true, closedCount: 4, remainingInWindow: 1, keptTab: { title: "New Tab", url: "chrome://newtab" } }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: "" };
    });
    const atomicRunners: BrowserRunners = { platform: "darwin", cdpFetchJson, execOsa: execOsaAtomic };
    const nt = await executeBrowserAction({ action: "new_tab", browser: "chrome", url: "chrome://newtab" }, atomicRunners);
    expect(nt.ok).toBe(true);
    const cot = await executeBrowserAction({ action: "close_other_tabs", browser: "chrome", openBlankFirst: true }, atomicRunners);
    expect(cot.ok).toBe(true);
    expect(cot.closedCount).toBe(4);
    expect(cot.remainingInWindow).toBe(1);
    expect(cot.keptTab).toEqual({ title: "New Tab", url: "chrome://newtab" });
  });

  it("handles close_other_tabs edge cases across Safari/Brave/Arc/CDP fallback and validates safe internal URLs", async () => {
    expect(isSafeBrowserInternalUrl("chrome://newtab")).toBe(true);
    expect(isSafeBrowserInternalUrl("chrome://bookmarks")).toBe(true);
    expect(isSafeBrowserInternalUrl("brave://settings")).toBe(true);
    expect(isSafeBrowserInternalUrl("about:blank")).toBe(true);
    expect(isSafeBrowserInternalUrl("chrome://crash")).toBe(false);
    expect(isSafeBrowserInternalUrl("javascript:alert(1)")).toBe(false);

    // Even when CDP is reachable, new_tab and close_other_tabs fall through cleanly to front-window JXA (never returning null or closing background windows).
    const cdpFetchJson = vi.fn(async (path: string) => {
      if (path === "/json/list") {
        return [{ id: "t1", type: "page", title: "Docs", url: "https://example.com" }];
      }
      throw new Error(`unexpected CDP call: ${path}`);
    });
    const captured: string[][] = [];
    const execOsa = vi.fn(async (args: string[]) => {
      const { argv } = extractScriptAndArgv(args);
      captured.push(argv);
      if (argv[2] === "close_other_tabs" && argv[3] === "0") {
        return {
          stdout: JSON.stringify({
            ok: true,
            closedCount: 0,
            remainingInWindow: 1,
            keptTab: { title: "Only Tab", url: "https://app.example.com/?token=secret123" },
          }),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          closedCount: 2,
          remainingInWindow: 1,
          keptTab: { title: "New Tab", url: argv[4] ?? "about:blank" },
        }),
        stderr: "",
      };
    });

    // Single-tab window with openBlankFirst=false: 0 closed, sensitive URL redacted in keptTab
    const single = await executeBrowserAction(
      { action: "close_other_tabs", browser: "chrome", openBlankFirst: false },
      { platform: "darwin", cdpFetchJson, execOsa },
    );
    expect(single.ok).toBe(true);
    expect(single.transport).toBe("osascript");
    expect(single.closedCount).toBe(0);
    expect(single.remainingInWindow).toBe(1);
    expect(single.keptTab?.url).toBe("https://app.example.com/?token=REDACTED");
    expect(single.info).toContain("仅有 1 个标签页");

    // Safari openBlankFirst=true uses about:blank
    const safariBlank = await executeBrowserAction(
      { action: "close_other_tabs", browser: "safari", openBlankFirst: true },
      { platform: "darwin", cdpFetchJson, execOsa },
    );
    expect(safariBlank.ok).toBe(true);
    expect(captured.at(-1)).toEqual(["Safari", "safari", "close_other_tabs", "1", "about:blank"]);

    // Brave openBlankFirst=true uses brave://newtab
    const braveBlank = await executeBrowserAction(
      { action: "close_other_tabs", browser: "brave", openBlankFirst: true },
      { platform: "darwin", cdpFetchJson, execOsa },
    );
    expect(braveBlank.ok).toBe(true);
    expect(captured.at(-1)).toEqual(["Brave Browser", "chromium", "close_other_tabs", "1", "brave://newtab"]);
  });

  it("opens external http(s) URLs in Safari/Chrome via fast native /usr/bin/open with zero osascript calls", async () => {
    const execOpen = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const execOsa = vi.fn(async () => {
      throw new Error("Command failed: osascript -l JavaScript -e ... (Automation denied)");
    });
    const cdpFetchJson = vi.fn();

    // Exact live-2715bedf5584 failure: Safari open_url("https://mail.google.com")
    const safariOpen = await executeBrowserAction(
      { action: "open_url", browser: "safari", url: "https://mail.google.com" },
      { platform: "darwin", execOpen, execOsa, cdpFetchJson },
    );
    expect(safariOpen.ok).toBe(true);
    expect(safariOpen.browser).toBe("safari");
    expect(safariOpen.transport).toBe("open");
    expect(safariOpen.url).toBe("https://mail.google.com/");
    expect(execOpen).toHaveBeenCalledWith(["-a", "Safari", "https://mail.google.com/"], expect.any(Number));
    expect(execOsa).not.toHaveBeenCalled();
    expect(cdpFetchJson).not.toHaveBeenCalled();

    // Sensitive query params are still redacted in returned result for new_tab external URLs
    const chromeNewTab = await executeBrowserAction(
      { action: "new_tab", browser: "chrome", url: "https://mail.google.com/mail/?token=secret_tok" },
      { platform: "darwin", execOpen, execOsa, cdpFetchJson },
    );
    expect(chromeNewTab.ok).toBe(true);
    expect(chromeNewTab.browser).toBe("chrome");
    expect(chromeNewTab.transport).toBe("open");
    expect(chromeNewTab.url).toBe("https://mail.google.com/mail/?token=REDACTED");
    expect(execOpen).toHaveBeenLastCalledWith(
      ["-a", "Google Chrome", "https://mail.google.com/mail/?token=secret_tok"],
      expect.any(Number),
    );
    expect(execOsa).not.toHaveBeenCalled();

    // Internal browser URLs (chrome://bookmarks) still route via JXA/CDP, NOT /usr/bin/open
    const execOsaInternal = vi.fn(async (args: string[]) => {
      const { argv } = extractScriptAndArgv(args);
      return { stdout: JSON.stringify({ ok: true, url: argv[2], reusedWindow: true }), stderr: "" };
    });
    const internalRes = await executeBrowserAction(
      { action: "open_url", browser: "chrome", url: "chrome://bookmarks" },
      {
        platform: "darwin",
        execOpen,
        execOsa: execOsaInternal,
        cdpFetchJson: vi.fn(async () => {
          throw new Error("no cdp");
        }),
      },
    );
    expect(internalRes.ok).toBe(true);
    expect(internalRes.transport).toBe("osascript");
    expect(execOpen).toHaveBeenCalledTimes(2);
    expect(execOsaInternal).toHaveBeenCalledTimes(1);
  });
});

describe("executeSystemSkill — native macOS atomic L0 skills", () => {
  it("handles volume set/delta/mute/read with clamping and strict argv", async () => {
    const capturedArgvs: string[][] = [];
    const execOsa = vi.fn(async (args: string[], timeoutMs: number) => {
      expect(timeoutMs).toBe(3000);
      const { argv } = extractScriptAndArgv(args);
      capturedArgvs.push(argv);
      return { stdout: JSON.stringify({ volume: 80, muted: false }), stderr: "" };
    });
    const runners: SystemSkillRunners = { platform: "darwin", execOsa };

    const clamped = await executeSystemSkill({ action: "volume", level: 150, mute: false }, runners);
    expect(clamped.ok).toBe(true);
    expect(clamped.volume).toBe(80);
    expect(clamped.muted).toBe(false);
    expect(capturedArgvs[0]).toEqual(["100", "", "false"]);

    const delta = await executeSystemSkill({ action: "volume", delta: -15 }, runners);
    expect(delta.ok).toBe(true);
    expect(capturedArgvs[1]).toEqual(["", "-15", ""]);

    const readOnly = await executeSystemSkill({ action: "volume" }, runners);
    expect(readOnly.ok).toBe(true);
    expect(capturedArgvs[2]).toEqual(["", "", ""]);

    const bad = await executeSystemSkill({ action: "volume", level: Number.NaN }, runners);
    expect(bad.ok).toBe(false);
  });

  it("handles media play_pause/next/previous and reports when no player is running", async () => {
    const execOsa = vi
      .fn()
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          ok: true,
          player: "Spotify",
          playerState: "playing",
          track: "Clair de Lune - Debussy",
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ ok: false, error: "no_media_player" }),
        stderr: "",
      });

    const runners: SystemSkillRunners = { platform: "darwin", execOsa };

    const played = await executeSystemSkill({ action: "media", cmd: "play_pause" }, runners);
    expect(played.ok).toBe(true);
    expect(played.player).toBe("Spotify");
    expect(played.playerState).toBe("playing");
    expect(played.track).toBe("Clair de Lune - Debussy");

    const none = await executeSystemSkill({ action: "media", cmd: "next" }, runners);
    expect(none.ok).toBe(false);
    expect(none.error).toContain("Spotify");

    const invalid = await executeSystemSkill({ action: "media" }, runners);
    expect(invalid.ok).toBe(false);
  });

  it("handles appearance dark/light/toggle/read", async () => {
    const execOsa = vi.fn(async (args: string[]) => {
      const { argv } = extractScriptAndArgv(args);
      const dark = argv[0] === "dark" || argv[0] === "toggle";
      return { stdout: JSON.stringify({ darkMode: dark, mode: dark ? "dark" : "light" }), stderr: "" };
    });
    const runners: SystemSkillRunners = { platform: "darwin", execOsa };

    const darkRes = await executeSystemSkill({ action: "appearance", mode: "dark" }, runners);
    expect(darkRes).toEqual({ ok: true, action: "appearance", darkMode: true, mode: "dark" });

    const lightRes = await executeSystemSkill({ action: "appearance", mode: "light" }, runners);
    expect(lightRes).toEqual({ ok: true, action: "appearance", darkMode: false, mode: "light" });

    const toggleRes = await executeSystemSkill({ action: "appearance", mode: "toggle" }, runners);
    expect(toggleRes.ok).toBe(true);
    expect(toggleRes.darkMode).toBe(true);
  });

  it("returns POSIX paths from finder_selection and respects item cap", async () => {
    const execOsa = vi.fn(async () => ({
      stdout: JSON.stringify({
        paths: ["/Users/alice/Desktop/report.pdf", "/Users/alice/Documents/项目计划.md"],
        count: 2,
        truncated: false,
      }),
      stderr: "",
    }));

    const res = await executeSystemSkill({ action: "finder_selection" }, { platform: "darwin", execOsa });
    expect(res.ok).toBe(true);
    expect(res.paths).toEqual(["/Users/alice/Desktop/report.pdf", "/Users/alice/Documents/项目计划.md"]);
    expect(res.count).toBe(2);
    expect(res.truncated).toBe(false);
  });

  it("posts macOS notifications safely via argv without any script interpolation", async () => {
    const hostileTitle = `Done"; do shell script "touch /tmp/pwned"; //`;
    const hostileMsg = `Build finished $(whoami) \`id\`\nline2`;
    const execOsa = vi.fn(async (args: string[]) => {
      const { script, argv } = extractScriptAndArgv(args);
      expect(script).not.toContain("pwned");
      expect(script).not.toContain("$(whoami)");
      expect(argv[0]).toBe(hostileTitle);
      expect(argv[1]).toBe("Build finished $(whoami) `id` line2");
      return { stdout: JSON.stringify({ notified: true }), stderr: "" };
    });

    const res = await executeSystemSkill(
      { action: "notify", title: hostileTitle, message: hostileMsg },
      { platform: "darwin", execOsa },
    );
    expect(res.ok).toBe(true);
    expect(res.notified).toBe(true);

    const missing = await executeSystemSkill({ action: "notify", title: "Only Title" }, { platform: "darwin", execOsa });
    expect(missing.ok).toBe(false);
  });

  it("returns front_window_info and rejects non-macOS platforms", async () => {
    const execOsa = vi.fn(async () => ({
      stdout: JSON.stringify({
        ok: true,
        app: "Google Chrome",
        bundleId: "com.google.Chrome",
        pid: 4242,
        title: "LinkShell — GitHub",
      }),
      stderr: "",
    }));

    const res = await executeSystemSkill({ action: "front_window_info" }, { platform: "darwin", execOsa });
    expect(res).toEqual({
      ok: true,
      action: "front_window_info",
      app: "Google Chrome",
      bundleId: "com.google.Chrome",
      pid: 4242,
      title: "LinkShell — GitHub",
    });

    const nonMac = await executeSystemSkill({ action: "front_window_info" }, { platform: "win32" });
    expect(nonMac.ok).toBe(false);
    expect(nonMac.error).toContain("macOS");
  });
});
