import { execFile } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";

const execFileAsync = promisify(execFile);

const MAX_TABS = 40;
const DEFAULT_EXCERPT_CHARS = 2_400;
const MAX_EXCERPT_CHARS = 6_000;
const MIN_EXCERPT_CHARS = 200;
const MAX_PAGE_LINKS = 30;
const MAX_TITLE_CHARS = 200;
const CDP_PROBE_TIMEOUT_MS = 150;
const CDP_CMD_TIMEOUT_MS = 1_500;
const OSASCRIPT_TIMEOUT_MS = 3_000;
const OPEN_TIMEOUT_MS = 5_000;
const DEFAULT_CDP_BASE_URL = "http://127.0.0.1:9222";

export type SupportedBrowser = "chrome" | "arc" | "safari" | "brave";

export type BrowserActionKind =
  | "list_tabs"
  | "switch_tab"
  | "read_page"
  | "open_url"
  | "new_tab"
  | "back"
  | "forward"
  | "reload"
  | "close_tab"
  | "close_other_tabs";

export interface BrowserActionParams {
  action: BrowserActionKind;
  browser?: SupportedBrowser;
  /** For switch_tab / close_tab / read_page: case-insensitive title or URL substring. */
  match?: string;
  /** 1-based window index. */
  windowIndex?: number;
  /** 1-based tab index. */
  tabIndex?: number;
  /** For open_url / new_tab: target http(s) or safe internal browser URL. */
  url?: string;
  /** For close_other_tabs: open a fresh blank tab first and close every pre-existing tab. */
  openBlankFirst?: boolean;
  /** For read_page: include extracted page links (default false, capped at 30). */
  includeLinks?: boolean;
  /** For read_page: max excerpt characters (default 2400, capped at 6000). */
  maxChars?: number;
}

export interface BrowserTabInfo {
  windowIndex: number;
  tabIndex: number;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserPageLink {
  text: string;
  url: string;
}

export interface BrowserActionResult {
  ok: boolean;
  action: BrowserActionKind;
  browser?: SupportedBrowser;
  transport?: "cdp" | "osascript" | "open";
  tabs?: BrowserTabInfo[];
  totalTabs?: number;
  truncated?: boolean;
  tab?: BrowserTabInfo;
  title?: string;
  url?: string;
  excerpt?: string;
  links?: BrowserPageLink[];
  jsDisabled?: boolean;
  closed?: { title: string; url: string; windowIndex?: number; tabIndex?: number };
  closedCount?: number;
  remainingInWindow?: number;
  keptTab?: { title: string; url: string };
  info?: string;
  error?: string;
}

export interface BrowserRunners {
  /** Execute `osascript` with explicit argv (never a shell string). */
  execOsa?: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
  /** Execute `/usr/bin/open` with explicit argv (fast native browser launch / URL open, zero TCC). */
  execOpen?: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
  /** Probe Chrome/Arc/Brave CDP JSON HTTP endpoint (default 150ms probe timeout). */
  cdpFetchJson?: (path: string, timeoutMs: number, method?: "GET" | "PUT") => Promise<unknown>;
  /** Execute a single CDP command on a target's webSocketDebuggerUrl. */
  cdpSendCommand?: (
    wsUrl: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>;
  /** Override platform detection for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override CDP base URL (defaults to `http://127.0.0.1:9222`). */
  cdpBaseUrl?: string;
}

export const READ_ONLY_BROWSER_ACTIONS: ReadonlySet<BrowserActionKind> = new Set<BrowserActionKind>([
  "list_tabs",
  "read_page",
]);

export function isReadOnlyBrowserAction(params: Pick<BrowserActionParams, "action">): boolean {
  return READ_ONLY_BROWSER_ACTIONS.has(params.action);
}

type BrowserEngine = "chromium" | "arc" | "safari";

interface BrowserSpec {
  id: SupportedBrowser;
  appName: string;
  bundleId: string;
  engine: BrowserEngine;
  supportsCdp: boolean;
}

const BROWSER_SPECS: Record<SupportedBrowser, BrowserSpec> = {
  chrome: {
    id: "chrome",
    appName: "Google Chrome",
    bundleId: "com.google.Chrome",
    engine: "chromium",
    supportsCdp: true,
  },
  arc: {
    id: "arc",
    appName: "Arc",
    bundleId: "company.thebrowser.Browser",
    engine: "arc",
    supportsCdp: true,
  },
  brave: {
    id: "brave",
    appName: "Brave Browser",
    bundleId: "com.brave.Browser",
    engine: "chromium",
    supportsCdp: true,
  },
  safari: {
    id: "safari",
    appName: "Safari",
    bundleId: "com.apple.Safari",
    engine: "safari",
    supportsCdp: false,
  },
};

const BROWSER_PRIORITY: readonly SupportedBrowser[] = ["chrome", "arc", "brave", "safari"];

const BROWSER_ALIASES: Record<string, SupportedBrowser> = {
  chrome: "chrome",
  "google chrome": "chrome",
  googlechrome: "chrome",
  "com.google.chrome": "chrome",
  谷歌: "chrome",
  谷歌浏览器: "chrome",
  arc: "arc",
  "arc browser": "arc",
  "company.thebrowser.browser": "arc",
  brave: "brave",
  "brave browser": "brave",
  "com.brave.browser": "brave",
  safari: "safari",
  "safari browser": "safari",
  "com.apple.safari": "safari",
  苹果浏览器: "safari",
};

export function normalizeBrowserName(raw?: string): SupportedBrowser | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  return BROWSER_ALIASES[key];
}

// ── Redaction & Input Validation ────────────────────────────────────────

const SENSITIVE_PARAM_RE =
  /(?:^|[_.-])(token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|auth[_-]?token|authorization|api[_-]?key|apikey|key|secret|client[_-]?secret|private[_-]?token|password|passwd|pwd|sig|signature|session|session[_-]?id|sid|jwt|bearer|code|state|oauth|credential|cred|cookie|csrf|xsrf|nonce|ticket|pat|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature)(?:$|[_.-])|(?:token|secret|apikey|api_key|password|passwd|signature|sessionid|session_id|credential|cookie|csrf|xsrf|bearer|jwt)$/i;

const SECRET_VALUE_RE =
  /^(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|ya29\.[0-9A-Za-z_-]{20,})$/;

const INLINE_SECRET_RE =
  /\b(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|ya29\.[0-9A-Za-z_-]{20,})\b/g;

const BEARER_TEXT_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}\b/gi;

const FALLBACK_URL_SECRET_RE =
  /([?&#][^=&#]*?(?:token|key|secret|auth|password|passwd|pwd|sig|signature|session|sid|jwt|bearer|code|cookie|csrf|xsrf|credential|pat)[^=&#]*=)([^&#]*)/gi;

function isSensitiveParam(key: string, value: string): boolean {
  if (SENSITIVE_PARAM_RE.test(key)) return true;
  if (value.length >= 16 && SECRET_VALUE_RE.test(value)) return true;
  return false;
}

function redactParamString(raw: string): string {
  const params = new URLSearchParams(raw);
  let changed = false;
  const entries: Array<[string, string]> = [];
  for (const [k, v] of params.entries()) {
    if (isSensitiveParam(k, v)) {
      entries.push([k, "REDACTED"]);
      changed = true;
    } else {
      entries.push([k, v]);
    }
  }
  if (!changed) return raw;
  const next = new URLSearchParams();
  for (const [k, v] of entries) next.append(k, v);
  return next.toString();
}

/**
 * Redacts sensitive query parameters, OAuth hash-fragment tokens, and URL basic-auth passwords.
 */
export function redactBrowserUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      parsed.password = "REDACTED";
    }
    if (parsed.search.length > 1) {
      const redactedQuery = redactParamString(parsed.search.slice(1));
      parsed.search = redactedQuery ? `?${redactedQuery}` : "";
    }
    if (parsed.hash.length > 1) {
      const frag = parsed.hash.slice(1);
      const qIdx = frag.indexOf("?");
      if (qIdx !== -1) {
        const hashPath = frag.slice(0, qIdx);
        const hashQuery = redactParamString(frag.slice(qIdx + 1));
        parsed.hash = `#${hashPath}?${hashQuery}`;
      } else if (/^[A-Za-z0-9_.-]+=/.test(frag)) {
        parsed.hash = `#${redactParamString(frag)}`;
      } else if (SECRET_VALUE_RE.test(frag) || INLINE_SECRET_RE.test(frag)) {
        INLINE_SECRET_RE.lastIndex = 0;
        parsed.hash = `#${frag.replace(INLINE_SECRET_RE, "REDACTED")}`;
      }
    }
    return parsed.toString();
  } catch {
    return trimmed
      .replace(FALLBACK_URL_SECRET_RE, "$1REDACTED")
      .replace(INLINE_SECRET_RE, "REDACTED");
  }
}

function redactPageExcerpt(text: string, maxChars: number): string {
  const collapsed = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return collapsed
    .replace(INLINE_SECRET_RE, "[REDACTED]")
    .replace(BEARER_TEXT_RE, "$1[REDACTED]")
    .slice(0, maxChars);
}

function sanitizeTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const n = Math.floor(raw);
  return n >= 1 ? n : undefined;
}

function clampExcerptChars(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_EXCERPT_CHARS;
  return Math.min(MAX_EXCERPT_CHARS, Math.max(MIN_EXCERPT_CHARS, Math.floor(raw)));
}

const SAFE_BROWSER_INTERNAL_URLS = new Set([
  "chrome://newtab",
  "chrome://newtab/",
  "chrome://bookmarks",
  "chrome://bookmarks/",
  "chrome://history",
  "chrome://history/",
  "chrome://settings",
  "chrome://settings/",
  "chrome://extensions",
  "chrome://extensions/",
  "chrome://downloads",
  "chrome://downloads/",
  "brave://newtab",
  "brave://newtab/",
  "brave://bookmarks",
  "brave://bookmarks/",
  "brave://history",
  "brave://history/",
  "brave://settings",
  "brave://settings/",
  "brave://extensions",
  "brave://extensions/",
  "brave://downloads",
  "brave://downloads/",
  "about:blank",
]);

export function isSafeBrowserInternalUrl(raw: string): boolean {
  return SAFE_BROWSER_INTERNAL_URLS.has(raw.trim().toLowerCase());
}

function defaultBlankTabUrl(spec: BrowserSpec): string {
  if (spec.engine === "safari" || spec.engine === "arc") return "about:blank";
  if (spec.id === "brave") return "brave://newtab";
  return "chrome://newtab";
}

function validateOpenUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "缺少有效的 url 参数" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "url 不能为空" };
  if (/[\r\n\0]/.test(trimmed)) return { ok: false, error: "url 包含非法控制字符" };
  if (SAFE_BROWSER_INTERNAL_URLS.has(trimmed.toLowerCase())) {
    return { ok: true, url: trimmed.toLowerCase() };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "url 格式无效（需包含 http:// 或 https://）" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `仅允许打开 http/https 链接，已拒绝协议：${parsed.protocol}` };
  }
  return { ok: true, url: parsed.toString() };
}

// ── Default OS / CDP Runners ────────────────────────────────────────────

async function defaultExecOsa(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("osascript", args, {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
}

async function defaultExecOpen(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("/usr/bin/open", args, {
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
}

function isExternalHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

async function executeOpenUrlNative(
  spec: BrowserSpec,
  action: "open_url" | "new_tab",
  url: string,
  execOpen: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>,
): Promise<BrowserActionResult> {
  try {
    await execOpen(["-a", spec.appName, url], OPEN_TIMEOUT_MS);
    return {
      ok: true,
      action,
      browser: spec.id,
      transport: "open",
      url: redactBrowserUrl(url),
      info: `已通过系统原生通道在 ${spec.appName} 中打开链接`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      browser: spec.id,
      transport: "open",
      error: msg.slice(0, 240),
    };
  }
}

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function isLoopbackWsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "ws:") return false;
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function createDefaultCdpFetchJson(baseUrl: string): (path: string, timeoutMs: number, method?: "GET" | "PUT") => Promise<unknown> {
  return async (path, timeoutMs, method = "GET") => {
    if (!isLoopbackHttpUrl(baseUrl)) {
      throw new Error("CDP endpoint must be loopback");
    }
    const targetUrl = new URL(path, baseUrl).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const res = await fetch(targetUrl, {
        method,
        signal: controller.signal,
        headers: { accept: "application/json, text/plain;q=0.9" },
      });
      if (!res.ok) {
        throw new Error(`CDP HTTP ${res.status}`);
      }
      const text = await res.text();
      if (!text.trim()) return {};
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return { text };
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

async function defaultCdpSendCommand(
  wsUrl: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  if (!isLoopbackWsUrl(wsUrl)) {
    throw new Error("Refusing non-loopback CDP WebSocket URL");
  }
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      finishError(new Error(`CDP command ${method} timed out`));
    }, timeoutMs);
    timer.unref();

    const cleanup = (): void => {
      clearTimeout(timer);
      ws.removeAllListeners();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {}
    };

    const finishResolve = (value: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    ws.once("open", () => {
      try {
        ws.send(JSON.stringify({ id: 1, method, params }));
      } catch (err) {
        finishError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(String(data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (msg.id !== 1) return;
        if (msg.error) {
          finishError(new Error(msg.error.message ?? `CDP error on ${method}`));
          return;
        }
        finishResolve(msg.result ?? {});
      } catch (err) {
        finishError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.once("error", (err) => {
      finishError(err instanceof Error ? err : new Error(String(err)));
    });

    ws.once("close", () => {
      finishError(new Error(`CDP socket closed before ${method} completed`));
    });
  });
}

// ── Static Parameterized JXA Scripts (ZERO string interpolation!) ───────

const DETECT_BROWSER_JXA = `
function run() {
  ObjC.import("AppKit");
  var bundleMap = {
    "com.google.chrome": "chrome",
    "company.thebrowser.browser": "arc",
    "com.brave.browser": "brave",
    "com.apple.safari": "safari"
  };
  var nameMap = {
    "google chrome": "chrome",
    "arc": "arc",
    "brave browser": "brave",
    "safari": "safari"
  };
  var ws = $.NSWorkspace.sharedWorkspace;
  var frontmost = null;
  try {
    var fApp = ws.frontmostApplication;
    if (fApp) {
      var fb = fApp.bundleIdentifier ? String(ObjC.unwrap(fApp.bundleIdentifier)).toLowerCase() : "";
      var fn = fApp.localizedName ? String(ObjC.unwrap(fApp.localizedName)).toLowerCase() : "";
      frontmost = bundleMap[fb] || nameMap[fn] || null;
    }
  } catch (e) {}

  var running = [];
  var seen = {};
  try {
    var apps = ws.runningApplications;
    var count = apps.count;
    for (var i = 0; i < count; i++) {
      var a = apps.objectAtIndex(i);
      var b = a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)).toLowerCase() : "";
      var n = a.localizedName ? String(ObjC.unwrap(a.localizedName)).toLowerCase() : "";
      var key = bundleMap[b] || nameMap[n] || null;
      if (key && !seen[key]) {
        seen[key] = true;
        running.push(key);
      }
    }
  } catch (e) {}

  return JSON.stringify({ frontmost: frontmost, running: running });
}
`;

const ACTIVATE_BROWSER_JXA = `
function run(argv) {
  var appName = argv[0];
  if (!appName) return JSON.stringify({ ok: false });
  var app = Application(appName);
  app.activate();
  return JSON.stringify({ ok: true });
}
`;

const LIST_TABS_JXA = `
function run(argv) {
  var appName = argv[0];
  var engine = argv[1];
  var maxTabs = parseInt(argv[2], 10) || 40;
  var app = Application(appName);
  if (!app.running()) {
    return JSON.stringify({ ok: false, error: appName + " is not running" });
  }
  var wins = [];
  try { wins = app.windows(); } catch (e) { wins = []; }
  var tabsOut = [];
  var totalTabs = 0;
  for (var wi = 0; wi < wins.length; wi++) {
    var win = wins[wi];
    var titles = null;
    var urls = null;
    try {
      titles = engine === "safari" ? win.tabs.name() : win.tabs.title();
      urls = win.tabs.url();
    } catch (e) {
      titles = null;
      urls = null;
    }

    var winTabs = null;
    var tabCount = 0;
    if (Array.isArray(titles) && Array.isArray(urls)) {
      tabCount = Math.max(titles.length, urls.length);
    } else {
      try { winTabs = win.tabs(); } catch (e) { continue; }
      if (!winTabs || !winTabs.length) continue;
      tabCount = winTabs.length;
    }
    if (tabCount === 0) continue;

    var activeIdx = -1;
    var activeId = "";
    var activeUrl = "";
    var activeTitle = "";
    if (wi === 0) {
      if (engine === "safari") {
        try {
          var ct = win.currentTab();
          try { activeIdx = Number(ct.index()); } catch (e) {}
          try { activeUrl = String(ct.url() || ""); } catch (e) {}
          try { activeTitle = String(ct.name() || ""); } catch (e) {}
        } catch (e) {}
      } else {
        try { activeIdx = Number(win.activeTabIndex()); } catch (e) {}
        if (!(activeIdx >= 1)) {
          try {
            var at = win.activeTab();
            try { activeId = String(at.id() || ""); } catch (e) {}
            try { activeUrl = String(at.url() || ""); } catch (e) {}
            try { activeTitle = String(at.title() || ""); } catch (e) {}
          } catch (e) {}
        }
      }
    }

    var ids = null;
    if (wi === 0 && engine === "arc" && activeId) {
      try { ids = win.tabs.id(); } catch (e) { ids = null; }
    }

    for (var ti = 0; ti < tabCount; ti++) {
      totalTabs++;
      if (tabsOut.length >= maxTabs) continue;
      var title = "";
      var url = "";
      var tid = "";
      if (titles && urls) {
        title = String(titles[ti] || "");
        url = String(urls[ti] || "");
      } else if (winTabs) {
        var t = winTabs[ti];
        try { title = String(engine === "safari" ? (t.name() || "") : (t.title() || "")); } catch (e) {}
        try { url = String(t.url() || ""); } catch (e) {}
      }
      if (ids && ti < ids.length) {
        tid = String(ids[ti] || "");
      } else if (wi === 0 && engine === "arc" && activeId && winTabs) {
        try { tid = String(winTabs[ti].id() || ""); } catch (e) {}
      }
      var isActive = false;
      if (wi === 0) {
        if (activeIdx >= 1) {
          isActive = (ti + 1) === activeIdx;
        } else if (activeId && tid) {
          isActive = tid === activeId;
        } else if (activeUrl || activeTitle) {
          isActive = url === activeUrl && title === activeTitle;
        }
      }
      tabsOut.push({
        windowIndex: wi + 1,
        tabIndex: ti + 1,
        title: title,
        url: url,
        active: isActive
      });
    }
  }
  return JSON.stringify({ ok: true, totalTabs: totalTabs, tabs: tabsOut });
}
`;

const SWITCH_TAB_JXA = `
function run(argv) {
  var appName = argv[0];
  var engine = argv[1];
  var matchStr = (argv[2] || "").trim().toLowerCase();
  var reqWin = parseInt(argv[3], 10) || 0;
  var reqTab = parseInt(argv[4], 10) || 0;
  var app = Application(appName);
  if (!app.running()) {
    return JSON.stringify({ ok: false, error: appName + " is not running" });
  }
  var wins = [];
  try { wins = app.windows(); } catch (e) { wins = []; }
  if (!wins.length) {
    return JSON.stringify({ ok: false, error: "no_windows" });
  }

  var targetWin = null;
  var targetTab = null;
  var foundWi = 0;
  var foundTi = 0;
  var foundTitle = "";
  var foundUrl = "";

  if (reqTab >= 1) {
    var wi = reqWin >= 1 ? reqWin - 1 : 0;
    if (wi < wins.length) {
      var w = wins[wi];
      var wt = [];
      try { wt = w.tabs(); } catch (e) { wt = []; }
      if (reqTab - 1 < wt.length) {
        targetWin = w;
        targetTab = wt[reqTab - 1];
        foundWi = wi + 1;
        foundTi = reqTab;
        try { foundTitle = String(engine === "safari" ? (targetTab.name() || "") : (targetTab.title() || "")); } catch (e) {}
        try { foundUrl = String(targetTab.url() || ""); } catch (e) {}
      }
    }
  } else if (matchStr) {
    var urlFallback = null;
    for (var i = 0; i < wins.length; i++) {
      var w2 = wins[i];
      var titles2 = null;
      var urls2 = null;
      try {
        titles2 = engine === "safari" ? w2.tabs.name() : w2.tabs.title();
        urls2 = w2.tabs.url();
      } catch (e) {
        titles2 = null;
        urls2 = null;
      }
      var tabs2 = null;
      var count2 = 0;
      if (Array.isArray(titles2) && Array.isArray(urls2)) {
        count2 = Math.max(titles2.length, urls2.length);
      } else {
        try { tabs2 = w2.tabs(); } catch (e) { continue; }
        count2 = tabs2.length;
      }
      for (var j = 0; j < count2; j++) {
        var title2 = "";
        var url2 = "";
        if (titles2 && urls2) {
          title2 = String(titles2[j] || "");
          url2 = String(urls2[j] || "");
        } else if (tabs2) {
          try { title2 = String(engine === "safari" ? (tabs2[j].name() || "") : (tabs2[j].title() || "")); } catch (e) {}
          try { url2 = String(tabs2[j].url() || ""); } catch (e) {}
        }
        if (title2.toLowerCase().indexOf(matchStr) !== -1) {
          targetWin = w2;
          targetTab = tabs2 ? tabs2[j] : w2.tabs()[j];
          foundWi = i + 1;
          foundTi = j + 1;
          foundTitle = title2;
          foundUrl = url2;
          break;
        }
        if (!urlFallback && url2.toLowerCase().indexOf(matchStr) !== -1) {
          urlFallback = { win: w2, tabIdx: j, wi: i + 1, ti: j + 1, title: title2, url: url2, tabsRef: tabs2 };
        }
      }
      if (targetTab) break;
    }
    if (!targetTab && urlFallback) {
      targetWin = urlFallback.win;
      targetTab = urlFallback.tabsRef ? urlFallback.tabsRef[urlFallback.tabIdx] : urlFallback.win.tabs()[urlFallback.tabIdx];
      foundWi = urlFallback.wi;
      foundTi = urlFallback.ti;
      foundTitle = urlFallback.title;
      foundUrl = urlFallback.url;
    }
  }

  if (!targetWin || !targetTab) {
    return JSON.stringify({ ok: false, error: "tab_not_found" });
  }

  try {
    if (engine === "safari") {
      targetWin.currentTab = targetTab;
    } else if (engine === "arc") {
      try { targetTab.select(); } catch (e) { targetWin.activeTabIndex = foundTi; }
    } else {
      targetWin.activeTabIndex = foundTi;
    }
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e) });
  }

  try { if (targetWin.minimized && targetWin.minimized()) targetWin.minimized = false; } catch (e) {}
  try { targetWin.index = 1; } catch (e) {}
  try { app.activate(); } catch (e) {}

  return JSON.stringify({
    ok: true,
    tab: {
      windowIndex: foundWi,
      tabIndex: foundTi,
      title: foundTitle,
      url: foundUrl,
      active: true
    }
  });
}
`;

const READ_PAGE_JXA = `
function run(argv) {
  var appName = argv[0];
  var engine = argv[1];
  var maxChars = Math.min(6000, Math.max(200, parseInt(argv[2], 10) || 2400));
  var includeLinks = argv[3] === "1";
  var reqWin = parseInt(argv[4], 10) || 0;
  var reqTab = parseInt(argv[5], 10) || 0;
  var matchStr = (argv[6] || "").trim().toLowerCase();

  var app = Application(appName);
  if (!app.running()) {
    return JSON.stringify({ ok: false, error: appName + " is not running" });
  }
  var wins = [];
  try { wins = app.windows(); } catch (e) { wins = []; }
  if (!wins.length) {
    return JSON.stringify({ ok: false, error: "no_windows" });
  }

  var targetTab = null;
  if (reqTab >= 1) {
    var wi = reqWin >= 1 ? reqWin - 1 : 0;
    if (wi < wins.length) {
      var wt = [];
      try { wt = wins[wi].tabs(); } catch (e) { wt = []; }
      if (reqTab - 1 < wt.length) targetTab = wt[reqTab - 1];
    }
  } else if (matchStr) {
    for (var i = 0; i < wins.length && !targetTab; i++) {
      var tabs2 = [];
      try { tabs2 = wins[i].tabs(); } catch (e) { continue; }
      for (var j = 0; j < tabs2.length; j++) {
        var t2 = tabs2[j];
        var ti2 = "";
        var u2 = "";
        try { ti2 = String(engine === "safari" ? (t2.name() || "") : (t2.title() || "")); } catch (e) {}
        try { u2 = String(t2.url() || ""); } catch (e) {}
        if (ti2.toLowerCase().indexOf(matchStr) !== -1 || u2.toLowerCase().indexOf(matchStr) !== -1) {
          targetTab = t2;
          break;
        }
      }
    }
  } else {
    var w0 = wins[0];
    try {
      targetTab = engine === "safari" ? w0.currentTab() : w0.activeTab();
    } catch (e) {}
  }

  if (!targetTab) {
    return JSON.stringify({ ok: false, error: "tab_not_found" });
  }

  var title = "";
  var url = "";
  try { title = String(engine === "safari" ? (targetTab.name() || "") : (targetTab.title() || "")); } catch (e) {}
  try { url = String(targetTab.url() || ""); } catch (e) {}

  var pageJs = "(function(maxC, withLinks){" +
    "var text = (document.body && document.body.innerText) ? document.body.innerText : '';" +
    "text = text.replace(/\\\\s+/g, ' ').trim().slice(0, maxC);" +
    "var out = { title: document.title || '', url: location.href || '', excerpt: text };" +
    "if (withLinks) {" +
      "var links = []; var seen = {}; var els = document.querySelectorAll('a[href]');" +
      "for (var k = 0; k < els.length && links.length < 30; k++) {" +
        "var h = els[k].href || ''; if (!/^https?:\\\\/\\\\//i.test(h) || seen[h]) continue;" +
        "var lt = (els[k].innerText || els[k].getAttribute('aria-label') || '').replace(/\\\\s+/g, ' ').trim().slice(0, 80);" +
        "if (!lt) continue; seen[h] = true; links.push({ text: lt, url: h });" +
      "}" +
      "out.links = links;" +
    "}" +
    "return JSON.stringify(out);" +
  "})(" + maxChars + "," + (includeLinks ? "true" : "false") + ")";

  try {
    var raw = engine === "safari"
      ? app.doJavaScript(pageJs, { in: targetTab })
      : targetTab.execute({ javascript: pageJs });
    if (typeof raw === "string" && raw.trim()) {
      var parsed = JSON.parse(raw);
      return JSON.stringify({
        ok: true,
        title: parsed.title || title,
        url: parsed.url || url,
        excerpt: typeof parsed.excerpt === "string" ? parsed.excerpt : "",
        links: Array.isArray(parsed.links) ? parsed.links : undefined,
        jsDisabled: false
      });
    }
  } catch (jsErr) {
    var safariFallback = "";
    if (engine === "safari") {
      try { safariFallback = String(targetTab.text() || "").slice(0, maxChars); } catch (e2) {}
    }
    return JSON.stringify({
      ok: true,
      title: title,
      url: url,
      excerpt: safariFallback,
      jsDisabled: true,
      jsError: String(jsErr)
    });
  }

  return JSON.stringify({ ok: true, title: title, url: url, excerpt: "", jsDisabled: false });
}
`;

const OPEN_URL_JXA = `
function run(argv) {
  var appName = argv[0];
  var engine = argv[1];
  var targetUrl = argv[2];
  var app = Application(appName);
  var openedInExisting = false;

  if (app.running()) {
    var wins = [];
    try { wins = app.windows(); } catch (e) { wins = []; }
    var targetWin = null;
    for (var wi = 0; wi < wins.length; wi++) {
      var candidate = wins[wi];
      var isMin = false;
      try { isMin = Boolean(candidate.minimized && candidate.minimized()); } catch (e) {}
      if (!isMin) {
        targetWin = candidate;
        break;
      }
    }
    if (!targetWin && wins.length > 0) targetWin = wins[0];
    if (targetWin) {
      try { if (targetWin.minimized && targetWin.minimized()) targetWin.minimized = false; } catch (e) {}
      try {
        if (engine === "safari") {
          var newTab = app.Tab({ url: targetUrl });
          targetWin.tabs.push(newTab);
          targetWin.currentTab = newTab;
          openedInExisting = true;
        } else {
          var reusedBlank = false;
          try {
            var cur = targetWin.activeTab();
            var curUrl = String(cur.url() || "").toLowerCase();
            if (
              curUrl === "chrome://newtab/" ||
              curUrl === "chrome://newtab" ||
              curUrl === "about:blank" ||
              curUrl === "brave://newtab/" ||
              curUrl === "brave://newtab"
            ) {
              cur.url = targetUrl;
              reusedBlank = true;
            }
          } catch (e) {}
          if (!reusedBlank) {
            var tab = app.Tab({ url: targetUrl });
            targetWin.tabs.push(tab);
            if (engine === "arc") {
              try { tab.select(); } catch (e) { try { targetWin.activeTabIndex = targetWin.tabs().length; } catch (e2) {} }
            } else {
              try { targetWin.activeTabIndex = targetWin.tabs().length; } catch (e) {}
            }
          }
          openedInExisting = true;
        }
        try { targetWin.index = 1; } catch (e) {}
      } catch (e) {}
    }
  }

  if (!openedInExisting) {
    try { app.activate(); } catch (e) {}
    var created = false;
    if (engine === "safari") {
      try {
        app.Document({ url: targetUrl }).make();
        created = true;
      } catch (e) {}
    } else {
      try {
        var newWin = app.Window().make();
        if (targetUrl !== "chrome://newtab" && targetUrl !== "chrome://newtab/" && targetUrl !== "brave://newtab" && targetUrl !== "brave://newtab/") {
          try { newWin.activeTab().url = targetUrl; } catch (e2) {}
        }
        created = true;
      } catch (e) {}
    }
    if (!created) {
      app.openLocation(targetUrl);
    }
  } else {
    try { app.activate(); } catch (e) {}
  }

  return JSON.stringify({ ok: true, url: targetUrl, reusedWindow: openedInExisting });
}
`;

const NEW_TAB_JXA = `
function run(argv) {
  var appName = argv[0];
  var engine = argv[1];
  var targetUrl = argv[3] || (engine === "safari" || engine === "arc" ? "about:blank" : "chrome://newtab");
  var app = Application(appName);

  var wins = [];
  if (app.running()) {
    try { wins = app.windows(); } catch (e) { wins = []; }
  } else {
    try { app.activate(); } catch (e) {}
    try { wins = app.windows(); } catch (e) { wins = []; }
  }

  var targetWin = null;
  var winIdx = 1;
  for (var wi = 0; wi < wins.length; wi++) {
    var candidate = wins[wi];
    var isMin = false;
    try { isMin = Boolean(candidate.minimized && candidate.minimized()); } catch (e) {}
    if (!isMin) {
      targetWin = candidate;
      winIdx = wi + 1;
      break;
    }
  }
  if (!targetWin && wins.length > 0) {
    targetWin = wins[0];
    winIdx = 1;
  }

  if (!targetWin) {
    try { app.activate(); } catch (e) {}
    try {
      if (engine === "safari") {
        app.Document({ url: targetUrl }).make();
      } else {
        var nw = app.Window().make();
        if (targetUrl !== "chrome://newtab" && targetUrl !== "chrome://newtab/" && targetUrl !== "brave://newtab" && targetUrl !== "brave://newtab/") {
          try { nw.activeTab().url = targetUrl; } catch (e2) {}
        }
      }
      return JSON.stringify({ ok: true, url: targetUrl, title: "New Tab", windowIndex: 1, tabIndex: 1, createdWindow: true });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String(e) });
    }
  }

  try { if (targetWin.minimized && targetWin.minimized()) targetWin.minimized = false; } catch (e) {}
  try {
    var newTab = app.Tab({ url: targetUrl });
    targetWin.tabs.push(newTab);
    var tabCount = 1;
    try { tabCount = targetWin.tabs().length; } catch (e) {}
    if (engine === "safari") {
      targetWin.currentTab = newTab;
    } else if (engine === "arc") {
      try { newTab.select(); } catch (e) { try { targetWin.activeTabIndex = tabCount; } catch (e2) {} }
    } else {
      try { targetWin.activeTabIndex = tabCount; } catch (e) {}
    }
    try { targetWin.index = 1; } catch (e) {}
    try { app.activate(); } catch (e) {}
    var title = "";
    var finalUrl = targetUrl;
    try { title = String(engine === "safari" ? (newTab.name() || "") : (newTab.title() || "")); } catch (e) {}
    try { finalUrl = String(newTab.url() || targetUrl); } catch (e) {}
    return JSON.stringify({
      ok: true,
      url: finalUrl,
      title: title || "New Tab",
      windowIndex: winIdx,
      tabIndex: tabCount
    });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e) });
  }
}
`;

const CLOSE_OTHER_TABS_JXA = `
function run(argv) {
  var appName = argv[0];
  var engine = argv[1];
  var openBlank = argv[3] === "1";
  var blankUrl = argv[4] || (engine === "safari" || engine === "arc" ? "about:blank" : "chrome://newtab");
  var app = Application(appName);

  if (!app.running()) {
    if (!openBlank) {
      return JSON.stringify({ ok: false, error: appName + " is not running" });
    }
    try { app.activate(); } catch (e) {}
  }

  var wins = [];
  try { wins = app.windows(); } catch (e) { wins = []; }
  var win = null;
  for (var wi = 0; wi < wins.length; wi++) {
    var candidate = wins[wi];
    var isMin = false;
    try { isMin = Boolean(candidate.minimized && candidate.minimized()); } catch (e) {}
    if (!isMin) {
      win = candidate;
      break;
    }
  }
  if (!win && wins.length > 0) win = wins[0];

  if (!win) {
    if (!openBlank) {
      return JSON.stringify({ ok: false, error: "no_windows" });
    }
    try {
      app.activate();
      if (engine === "safari") {
        app.Document({ url: blankUrl }).make();
      } else {
        app.Window().make();
      }
      return JSON.stringify({
        ok: true,
        closedCount: 0,
        remainingInWindow: 1,
        keptTab: { title: "New Tab", url: blankUrl }
      });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String(e) });
    }
  }

  try { if (win.minimized && win.minimized()) win.minimized = false; } catch (e) {}
  try { win.index = 1; } catch (e) {}
  try { app.activate(); } catch (e) {}

  var keepIndex = -1;
  var keptTitle = "";
  var keptUrl = "";
  var closedCount = 0;

  if (engine === "safari") {
    if (openBlank) {
      var newTab = app.Tab({ url: blankUrl });
      win.tabs.push(newTab);
      win.currentTab = newTab;
    }
    var safariTabs = [];
    try { safariTabs = win.tabs(); } catch (e) { safariTabs = []; }
    if (!safariTabs.length) {
      return JSON.stringify({ ok: false, error: "no_tabs" });
    }
    var cur = null;
    try { cur = win.currentTab(); } catch (e) {}
    if (cur) {
      var curIdx = NaN;
      try { curIdx = Number(cur.index()); } catch (e) {}
      if (isFinite(curIdx) && curIdx >= 1 && curIdx <= safariTabs.length) {
        keepIndex = curIdx - 1;
      } else {
        var curUrl = "";
        var curName = "";
        try { curUrl = String(cur.url() || ""); } catch (e) {}
        try { curName = String(cur.name() || ""); } catch (e) {}
        for (var si = safariTabs.length - 1; si >= 0; si--) {
          var su = "";
          var sn = "";
          try { su = String(safariTabs[si].url() || ""); } catch (e) {}
          try { sn = String(safariTabs[si].name() || ""); } catch (e) {}
          if (su === curUrl && sn === curName) {
            keepIndex = si;
            break;
          }
        }
      }
    }
    if (openBlank && (keepIndex < 0 || keepIndex >= safariTabs.length)) {
      keepIndex = safariTabs.length - 1;
    }
    if (!isFinite(keepIndex) || keepIndex < 0 || keepIndex >= safariTabs.length) {
      return JSON.stringify({ ok: false, error: "active_tab_unknown" });
    }
    try { keptTitle = String(safariTabs[keepIndex].name() || ""); } catch (e) {}
    try { keptUrl = String(safariTabs[keepIndex].url() || ""); } catch (e) {}
    for (var sClose = safariTabs.length - 1; sClose >= 0; sClose--) {
      if (sClose === keepIndex) continue;
      try {
        safariTabs[sClose].close();
        closedCount++;
      } catch (e) {}
    }
    var sRemain = 1;
    try { sRemain = win.tabs().length; } catch (e) {}
    return JSON.stringify({
      ok: true,
      closedCount: closedCount,
      remainingInWindow: sRemain,
      keptTab: { title: keptTitle || "New Tab", url: keptUrl || blankUrl }
    });
  }

  // Chromium (Chrome / Brave) & Arc
  var newTabId = "";
  if (openBlank) {
    var fresh = app.Tab({ url: blankUrl });
    win.tabs.push(fresh);
    try { newTabId = String(fresh.id() || ""); } catch (e) {}
    var countAfterPush = 0;
    try { countAfterPush = win.tabs().length; } catch (e) {}
    if (engine === "arc") {
      try { fresh.select(); } catch (e) { try { if (countAfterPush > 0) win.activeTabIndex = countAfterPush; } catch (e2) {} }
    } else if (countAfterPush > 0) {
      try { win.activeTabIndex = countAfterPush; } catch (e) {}
    }
  }

  var tabsNow = [];
  try { tabsNow = win.tabs(); } catch (e) { tabsNow = []; }
  if (!tabsNow.length) {
    return JSON.stringify({ ok: false, error: "no_tabs" });
  }

  if (openBlank) {
    if (newTabId) {
      for (var ni = tabsNow.length - 1; ni >= 0; ni--) {
        var tid = "";
        try { tid = String(tabsNow[ni].id() || ""); } catch (e) {}
        if (tid === newTabId) {
          keepIndex = ni;
          break;
        }
      }
    }
    if (keepIndex < 0) keepIndex = tabsNow.length - 1;
  } else {
    var activeIdx = NaN;
    try { activeIdx = Number(win.activeTabIndex()); } catch (e) {}
    if (isFinite(activeIdx) && activeIdx >= 1 && activeIdx <= tabsNow.length) {
      keepIndex = activeIdx - 1;
    } else {
      var at = null;
      var atId = "";
      var atUrl = "";
      var atTitle = "";
      try { at = win.activeTab(); } catch (e) {}
      if (at) {
        try { atId = String(at.id() || ""); } catch (e) {}
        try { atUrl = String(at.url() || ""); } catch (e) {}
        try { atTitle = String(at.title() || ""); } catch (e) {}
      }
      for (var ai = 0; ai < tabsNow.length; ai++) {
        var cid = "";
        try { cid = String(tabsNow[ai].id() || ""); } catch (e) {}
        if (atId && cid === atId) {
          keepIndex = ai;
          break;
        }
        var cu = "";
        var ct = "";
        try { cu = String(tabsNow[ai].url() || ""); } catch (e) {}
        try { ct = String(tabsNow[ai].title() || ""); } catch (e) {}
        if ((atUrl || atTitle) && cu === atUrl && ct === atTitle) {
          keepIndex = ai;
          break;
        }
      }
    }
  }

  if (!isFinite(keepIndex) || keepIndex < 0 || keepIndex >= tabsNow.length) {
    return JSON.stringify({ ok: false, error: "active_tab_unknown" });
  }

  try { keptTitle = String(tabsNow[keepIndex].title() || ""); } catch (e) {}
  try { keptUrl = String(tabsNow[keepIndex].url() || ""); } catch (e) {}

  for (var i = tabsNow.length - 1; i >= 0; i--) {
    if (i === keepIndex) continue;
    try {
      tabsNow[i].close();
      closedCount++;
    } catch (e) {}
  }

  var remaining = 1;
  try { remaining = win.tabs().length; } catch (e) {}
  return JSON.stringify({
    ok: true,
    closedCount: closedCount,
    remainingInWindow: remaining,
    keptTab: { title: keptTitle || (openBlank ? "New Tab" : ""), url: keptUrl || (openBlank ? blankUrl : "") }
  });
}
`;

const NAV_OR_CLOSE_JXA = `
function run(argv) {
  var appName = argv[0];
  var engine = argv[1];
  var action = argv[2];
  var matchStr = (argv[3] || "").trim().toLowerCase();
  var reqWin = parseInt(argv[4], 10) || 0;
  var reqTab = parseInt(argv[5], 10) || 0;
  var hasExplicitTarget = reqTab >= 1 || matchStr.length > 0;

  var app = Application(appName);
  if (!app.running()) {
    return JSON.stringify({ ok: false, error: appName + " is not running" });
  }
  var wins = [];
  try { wins = app.windows(); } catch (e) { wins = []; }
  if (!wins.length) {
    return JSON.stringify({ ok: false, error: "no_windows" });
  }

  var targetWin = null;
  var targetTab = null;
  var foundWi = 0;
  var foundTi = 0;
  var totalMatches = 0;
  var tabsInWindow = 0;

  if (reqTab >= 1) {
    var wi = reqWin >= 1 ? reqWin - 1 : 0;
    if (wi < wins.length) {
      var wt = [];
      try { wt = wins[wi].tabs(); } catch (e) { wt = []; }
      tabsInWindow = wt.length;
      if (reqTab - 1 < wt.length) {
        targetWin = wins[wi];
        targetTab = wt[reqTab - 1];
        foundWi = wi + 1;
        foundTi = reqTab;
        totalMatches = 1;
      }
    }
  } else if (matchStr) {
    for (var i = 0; i < wins.length; i++) {
      var tabs2 = [];
      try { tabs2 = wins[i].tabs(); } catch (e) { continue; }
      for (var j = 0; j < tabs2.length; j++) {
        var t2 = tabs2[j];
        var ti2 = "";
        var u2 = "";
        try { ti2 = String(engine === "safari" ? (t2.name() || "") : (t2.title() || "")); } catch (e) {}
        try { u2 = String(t2.url() || ""); } catch (e) {}
        if (ti2.toLowerCase().indexOf(matchStr) !== -1 || u2.toLowerCase().indexOf(matchStr) !== -1) {
          totalMatches++;
          if (!targetTab) {
            targetWin = wins[i];
            targetTab = t2;
            foundWi = i + 1;
            foundTi = j + 1;
            tabsInWindow = tabs2.length;
          }
        }
      }
    }
  } else {
    targetWin = wins[0];
    foundWi = 1;
    try {
      var w0Tabs = targetWin.tabs();
      tabsInWindow = w0Tabs.length;
    } catch (e) {}
    try {
      if (engine === "safari") {
        targetTab = targetWin.currentTab();
        try { foundTi = Number(targetTab.index()) || 1; } catch (e) { foundTi = 1; }
      } else {
        targetTab = targetWin.activeTab();
        try { foundTi = Number(targetWin.activeTabIndex()) || 1; } catch (e) { foundTi = 1; }
      }
    } catch (e) {}
  }

  if (!targetTab) {
    return JSON.stringify({
      ok: false,
      error: hasExplicitTarget ? "tab_not_found" : "no_active_tab"
    });
  }

  var title = "";
  var url = "";
  try { title = String(engine === "safari" ? (targetTab.name() || "") : (targetTab.title() || "")); } catch (e) {}
  try { url = String(targetTab.url() || ""); } catch (e) {}

  if (action === "close_tab") {
    targetTab.close();
    return JSON.stringify({
      ok: true,
      closed: { title: title, url: url, windowIndex: foundWi, tabIndex: foundTi },
      remainingInWindow: Math.max(0, tabsInWindow - 1),
      extraMatches: Math.max(0, totalMatches - 1)
    });
  }

  if (action === "reload") {
    if (engine === "safari") {
      try {
        app.doJavaScript("location.reload()", { in: targetTab });
      } catch (e) {
        if (url) targetTab.url = url;
      }
    } else {
      targetTab.reload();
    }
    return JSON.stringify({ ok: true, title: title, url: url });
  }

  if (action === "back" || action === "forward") {
    if (engine === "safari") {
      var jsNav = action === "back" ? "history.back()" : "history.forward()";
      try {
        app.doJavaScript(jsNav, { in: targetTab });
        return JSON.stringify({ ok: true, title: title, url: url });
      } catch (e) {
        return JSON.stringify({ ok: false, jsDisabled: true, title: title, url: url, error: "safari_js_disabled" });
      }
    }
    if (action === "back") targetTab.goBack();
    else targetTab.goForward();
    return JSON.stringify({ ok: true, title: title, url: url });
  }

  return JSON.stringify({ ok: false, error: "unsupported_action" });
}
`;

function buildReadPageCdpExpression(maxChars: number, includeLinks: boolean): string {
  const safeMax = clampExcerptChars(maxChars);
  const safeLinks = includeLinks ? "true" : "false";
  return `(function(maxC, withLinks){
    var text = (document.body && document.body.innerText) ? document.body.innerText : '';
    text = text.replace(/\\s+/g, ' ').trim().slice(0, maxC);
    var out = { title: document.title || '', url: location.href || '', excerpt: text };
    if (withLinks) {
      var links = [];
      var seen = {};
      var els = document.querySelectorAll('a[href]');
      for (var i = 0; i < els.length && links.length < ${MAX_PAGE_LINKS}; i++) {
        var h = els[i].href || '';
        if (!/^https?:\\/\\//i.test(h) || seen[h]) continue;
        var lt = (els[i].innerText || els[i].getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
        if (!lt) continue;
        seen[h] = true;
        links.push({ text: lt, url: h });
      }
      out.links = links;
    }
    return JSON.stringify(out);
  })(${safeMax}, ${safeLinks})`;
}

// ── CDP Fast Path ───────────────────────────────────────────────────────

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

function parseCdpTargets(raw: unknown): CdpTarget[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const targets: CdpTarget[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id : "";
    const type = typeof obj.type === "string" ? obj.type : "";
    if (!id || type !== "page") continue;
    const url = typeof obj.url === "string" ? obj.url : "";
    if (url.startsWith("devtools://")) continue;
    targets.push({
      id,
      type,
      title: typeof obj.title === "string" ? obj.title : "",
      url,
      ...(typeof obj.webSocketDebuggerUrl === "string" ? { webSocketDebuggerUrl: obj.webSocketDebuggerUrl } : {}),
    });
  }
  return targets;
}

function findCdpTarget(
  targets: CdpTarget[],
  params: BrowserActionParams,
): { target: CdpTarget; index: number; totalMatches: number } | undefined {
  const reqTab = parsePositiveInt(params.tabIndex);
  const match = typeof params.match === "string" ? params.match.trim().toLowerCase() : "";

  if (reqTab !== undefined) {
    const idx = reqTab - 1;
    const target = targets[idx];
    if (!target) return undefined;
    return { target, index: idx, totalMatches: 1 };
  }

  if (match) {
    let firstTitle: { target: CdpTarget; index: number } | undefined;
    let firstUrl: { target: CdpTarget; index: number } | undefined;
    let totalMatches = 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]!;
      const titleHit = t.title.toLowerCase().includes(match);
      const urlHit = t.url.toLowerCase().includes(match);
      if (titleHit || urlHit) {
        totalMatches++;
        if (titleHit && !firstTitle) firstTitle = { target: t, index: i };
        else if (urlHit && !firstUrl) firstUrl = { target: t, index: i };
      }
    }
    const chosen = firstTitle ?? firstUrl;
    if (!chosen) return undefined;
    return { ...chosen, totalMatches };
  }

  const first = targets[0];
  if (!first) return undefined;
  return { target: first, index: 0, totalMatches: 1 };
}

function parsePageLinks(raw: unknown): BrowserPageLink[] {
  if (!Array.isArray(raw)) return [];
  const out: BrowserPageLink[] = [];
  for (const item of raw.slice(0, MAX_PAGE_LINKS)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const text = sanitizeTitle(obj.text).slice(0, 80);
    const url = typeof obj.url === "string" ? redactBrowserUrl(obj.url) : "";
    if (text && url) out.push({ text, url });
  }
  return out;
}

async function tryExecuteViaCdp(
  browser: SupportedBrowser,
  params: BrowserActionParams,
  cdpFetchJson: (path: string, timeoutMs: number, method?: "GET" | "PUT") => Promise<unknown>,
  cdpSendCommand: (
    wsUrl: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>,
  bestEffortActivate: (() => Promise<void>) | undefined,
): Promise<BrowserActionResult | undefined> {
  // Fast probe (150ms) to confirm Chromium debugging port is active.
  let rawList: unknown;
  try {
    rawList = await cdpFetchJson("/json/list", CDP_PROBE_TIMEOUT_MS, "GET");
  } catch {
    return undefined;
  }
  const targets = parseCdpTargets(rawList);
  if (!targets) return undefined;

  if (params.action === "list_tabs") {
    const tabs: BrowserTabInfo[] = targets.slice(0, MAX_TABS).map((t, i) => ({
      windowIndex: 1,
      tabIndex: i + 1,
      title: sanitizeTitle(t.title),
      url: redactBrowserUrl(t.url),
      active: i === 0,
    }));
    return {
      ok: true,
      action: "list_tabs",
      browser,
      transport: "cdp",
      tabs,
      totalTabs: targets.length,
      truncated: targets.length > MAX_TABS,
    };
  }

  if (params.action === "new_tab" || params.action === "close_other_tabs") {
    // Route through front-window JXA so we never accidentally close tabs across background windows.
    return undefined;
  }

  if (params.action === "open_url") {
    const valid = validateOpenUrl(params.url);
    if (!valid.ok) {
      return { ok: false, action: "open_url", browser, transport: "cdp", error: valid.error };
    }
    try {
      const created = (await cdpFetchJson(
        `/json/new?${encodeURIComponent(valid.url)}`,
        CDP_CMD_TIMEOUT_MS,
        "PUT",
      )) as Record<string, unknown>;
      if (bestEffortActivate) {
        try {
          await bestEffortActivate();
        } catch {}
      }
      return {
        ok: true,
        action: "open_url",
        browser,
        transport: "cdp",
        url: redactBrowserUrl(typeof created?.url === "string" && created.url ? created.url : valid.url),
        title: sanitizeTitle(created?.title),
      };
    } catch {
      return undefined;
    }
  }

  if (params.action === "switch_tab") {
    const hasCriteria = Boolean((params.match && params.match.trim()) || parsePositiveInt(params.tabIndex));
    if (!hasCriteria) {
      return {
        ok: false,
        action: "switch_tab",
        browser,
        transport: "cdp",
        error: "switch_tab 需要提供 match（标题/URL关键词）或 tabIndex",
      };
    }
    const found = findCdpTarget(targets, params);
    if (!found) {
      return {
        ok: false,
        action: "switch_tab",
        browser,
        transport: "cdp",
        error: "未找到匹配的标签页",
      };
    }
    try {
      await cdpFetchJson(`/json/activate/${encodeURIComponent(found.target.id)}`, CDP_CMD_TIMEOUT_MS, "GET");
      if (bestEffortActivate) {
        try {
          await bestEffortActivate();
        } catch {}
      }
      return {
        ok: true,
        action: "switch_tab",
        browser,
        transport: "cdp",
        tab: {
          windowIndex: 1,
          tabIndex: found.index + 1,
          title: sanitizeTitle(found.target.title),
          url: redactBrowserUrl(found.target.url),
          active: true,
        },
      };
    } catch {
      return undefined;
    }
  }

  if (params.action === "read_page") {
    const found = findCdpTarget(targets, params);
    if (!found) {
      return { ok: false, action: "read_page", browser, transport: "cdp", error: "未找到可读取的标签页" };
    }
    const maxChars = clampExcerptChars(params.maxChars);
    const includeLinks = params.includeLinks === true;
    const baseTitle = sanitizeTitle(found.target.title);
    const baseUrl = redactBrowserUrl(found.target.url);

    if (!found.target.webSocketDebuggerUrl) {
      return {
        ok: true,
        action: "read_page",
        browser,
        transport: "cdp",
        title: baseTitle,
        url: baseUrl,
        excerpt: "",
        info: "当前标签页未暴露 CDP WebSocket，已返回标题与 URL",
      };
    }

    try {
      const evalRes = await cdpSendCommand(
        found.target.webSocketDebuggerUrl,
        "Runtime.evaluate",
        {
          expression: buildReadPageCdpExpression(maxChars, includeLinks),
          returnByValue: true,
        },
        CDP_CMD_TIMEOUT_MS,
      );
      const resultObj = evalRes.result as { value?: unknown } | undefined;
      if (typeof resultObj?.value === "string") {
        const parsed = JSON.parse(resultObj.value) as {
          title?: unknown;
          url?: unknown;
          excerpt?: unknown;
          links?: unknown;
        };
        const links = includeLinks ? parsePageLinks(parsed.links) : undefined;
        return {
          ok: true,
          action: "read_page",
          browser,
          transport: "cdp",
          title: sanitizeTitle(parsed.title) || baseTitle,
          url: typeof parsed.url === "string" && parsed.url ? redactBrowserUrl(parsed.url) : baseUrl,
          excerpt: typeof parsed.excerpt === "string" ? redactPageExcerpt(parsed.excerpt, maxChars) : "",
          ...(links ? { links } : {}),
        };
      }
    } catch {
      return {
        ok: true,
        action: "read_page",
        browser,
        transport: "cdp",
        title: baseTitle,
        url: baseUrl,
        excerpt: "",
        info: "页面脚本读取受限，已降级返回标题与 URL",
      };
    }

    return {
      ok: true,
      action: "read_page",
      browser,
      transport: "cdp",
      title: baseTitle,
      url: baseUrl,
      excerpt: "",
    };
  }

  if (params.action === "close_tab") {
    const hasExplicitTarget = Boolean((params.match && params.match.trim()) || parsePositiveInt(params.tabIndex));
    const found = findCdpTarget(targets, params);
    if (!found) {
      return {
        ok: false,
        action: "close_tab",
        browser,
        transport: "cdp",
        error: hasExplicitTarget ? "未找到匹配的标签页，未执行关闭" : "当前没有可关闭的标签页",
      };
    }
    try {
      await cdpFetchJson(`/json/close/${encodeURIComponent(found.target.id)}`, CDP_CMD_TIMEOUT_MS, "GET");
      const remaining = Math.max(0, targets.length - 1);
      const extraMatches = Math.max(0, found.totalMatches - 1);
      const notes: string[] = [];
      notes.push(remaining === 0 ? "已关闭最后一个标签页" : `剩余 ${remaining} 个标签页`);
      if (extraMatches > 0) {
        notes.push(`另有 ${extraMatches} 个同类标签页保持打开（每次仅安全关闭 1 个）`);
      }
      return {
        ok: true,
        action: "close_tab",
        browser,
        transport: "cdp",
        closed: {
          title: sanitizeTitle(found.target.title),
          url: redactBrowserUrl(found.target.url),
          windowIndex: 1,
          tabIndex: found.index + 1,
        },
        info: notes.join("；"),
      };
    } catch {
      return undefined;
    }
  }

  if (params.action === "reload" || params.action === "back" || params.action === "forward") {
    const found = findCdpTarget(targets, params);
    if (!found) {
      return { ok: false, action: params.action, browser, transport: "cdp", error: "未找到活跃标签页" };
    }
    if (!found.target.webSocketDebuggerUrl) return undefined;
    try {
      if (params.action === "reload") {
        await cdpSendCommand(found.target.webSocketDebuggerUrl, "Page.reload", {}, CDP_CMD_TIMEOUT_MS);
        return {
          ok: true,
          action: "reload",
          browser,
          transport: "cdp",
          title: sanitizeTitle(found.target.title),
          url: redactBrowserUrl(found.target.url),
        };
      }
      const hist = await cdpSendCommand(
        found.target.webSocketDebuggerUrl,
        "Page.getNavigationHistory",
        {},
        CDP_CMD_TIMEOUT_MS,
      );
      const currentIndex = typeof hist.currentIndex === "number" ? hist.currentIndex : -1;
      const entries = Array.isArray(hist.entries)
        ? (hist.entries as Array<{ id?: number; url?: string; title?: string }>)
        : [];
      const nextIndex = params.action === "back" ? currentIndex - 1 : currentIndex + 1;
      const targetEntry = entries[nextIndex];
      if (!targetEntry || typeof targetEntry.id !== "number") {
        return {
          ok: true,
          action: params.action,
          browser,
          transport: "cdp",
          title: sanitizeTitle(found.target.title),
          url: redactBrowserUrl(found.target.url),
          info: params.action === "back" ? "已在浏览历史起点，无法继续后退" : "已在浏览历史终点，无法继续前进",
        };
      }
      await cdpSendCommand(
        found.target.webSocketDebuggerUrl,
        "Page.navigateToHistoryEntry",
        { entryId: targetEntry.id },
        CDP_CMD_TIMEOUT_MS,
      );
      return {
        ok: true,
        action: params.action,
        browser,
        transport: "cdp",
        title: sanitizeTitle(targetEntry.title ?? found.target.title),
        url: redactBrowserUrl(targetEntry.url ?? found.target.url),
      };
    } catch {
      return undefined;
    }
  }

  return undefined;
}

// ── osascript JXA Helpers ───────────────────────────────────────────────

async function runJxaJson<T>(
  execOsa: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>,
  script: string,
  argv: string[],
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const args = ["-l", "JavaScript", "-e", script, "--", ...argv];
  try {
    const { stdout } = await execOsa(args, OSASCRIPT_TIMEOUT_MS);
    const trimmed = stdout.trim();
    if (!trimmed) return { ok: false, error: "osascript 返回为空" };
    return { ok: true, data: JSON.parse(trimmed) as T };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.slice(0, 240) };
  }
}

async function detectActiveBrowser(
  execOsa: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>,
): Promise<SupportedBrowser | undefined> {
  const res = await runJxaJson<{ frontmost?: string | null; running?: string[] }>(execOsa, DETECT_BROWSER_JXA, []);
  if (!res.ok) return undefined;
  const front = normalizeBrowserName(res.data.frontmost ?? undefined);
  if (front) return front;
  const runningSet = new Set<SupportedBrowser>();
  if (Array.isArray(res.data.running)) {
    for (const item of res.data.running) {
      const normalized = normalizeBrowserName(item);
      if (normalized) runningSet.add(normalized);
    }
  }
  for (const candidate of BROWSER_PRIORITY) {
    if (runningSet.has(candidate)) return candidate;
  }
  return undefined;
}

async function executeViaOsa(
  spec: BrowserSpec,
  params: BrowserActionParams,
  execOsa: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>,
): Promise<BrowserActionResult> {
  if (params.action === "list_tabs") {
    const res = await runJxaJson<{
      ok: boolean;
      totalTabs?: number;
      tabs?: Array<{ windowIndex?: number; tabIndex?: number; title?: string; url?: string; active?: boolean }>;
      error?: string;
    }>(execOsa, LIST_TABS_JXA, [spec.appName, spec.engine, String(MAX_TABS)]);
    if (!res.ok) {
      return { ok: false, action: "list_tabs", browser: spec.id, transport: "osascript", error: res.error };
    }
    if (!res.data.ok) {
      return {
        ok: false,
        action: "list_tabs",
        browser: spec.id,
        transport: "osascript",
        error: res.data.error ?? "读取标签页失败",
      };
    }
    const rawTabs = Array.isArray(res.data.tabs) ? res.data.tabs : [];
    const tabs: BrowserTabInfo[] = rawTabs.slice(0, MAX_TABS).map((t, i) => ({
      windowIndex: parsePositiveInt(t.windowIndex) ?? 1,
      tabIndex: parsePositiveInt(t.tabIndex) ?? i + 1,
      title: sanitizeTitle(t.title),
      url: redactBrowserUrl(typeof t.url === "string" ? t.url : ""),
      active: t.active === true,
    }));
    const totalTabs = typeof res.data.totalTabs === "number" ? res.data.totalTabs : tabs.length;
    return {
      ok: true,
      action: "list_tabs",
      browser: spec.id,
      transport: "osascript",
      tabs,
      totalTabs,
      truncated: totalTabs > tabs.length,
    };
  }

  if (params.action === "switch_tab") {
    const matchStr = typeof params.match === "string" ? params.match.trim() : "";
    const winIdx = parsePositiveInt(params.windowIndex);
    const tabIdx = parsePositiveInt(params.tabIndex);
    if (!matchStr && tabIdx === undefined) {
      return {
        ok: false,
        action: "switch_tab",
        browser: spec.id,
        transport: "osascript",
        error: "switch_tab 需要提供 match（标题/URL关键词）或 tabIndex",
      };
    }
    const res = await runJxaJson<{
      ok: boolean;
      tab?: { windowIndex?: number; tabIndex?: number; title?: string; url?: string; active?: boolean };
      error?: string;
    }>(execOsa, SWITCH_TAB_JXA, [
      spec.appName,
      spec.engine,
      matchStr,
      winIdx ? String(winIdx) : "",
      tabIdx ? String(tabIdx) : "",
    ]);
    if (!res.ok) {
      return { ok: false, action: "switch_tab", browser: spec.id, transport: "osascript", error: res.error };
    }
    if (!res.data.ok || !res.data.tab) {
      return {
        ok: false,
        action: "switch_tab",
        browser: spec.id,
        transport: "osascript",
        error: res.data.error === "tab_not_found" ? "未找到匹配的标签页" : (res.data.error ?? "切换标签页失败"),
      };
    }
    return {
      ok: true,
      action: "switch_tab",
      browser: spec.id,
      transport: "osascript",
      tab: {
        windowIndex: parsePositiveInt(res.data.tab.windowIndex) ?? winIdx ?? 1,
        tabIndex: parsePositiveInt(res.data.tab.tabIndex) ?? tabIdx ?? 1,
        title: sanitizeTitle(res.data.tab.title),
        url: redactBrowserUrl(typeof res.data.tab.url === "string" ? res.data.tab.url : ""),
        active: true,
      },
    };
  }

  if (params.action === "read_page") {
    const maxChars = clampExcerptChars(params.maxChars);
    const includeLinks = params.includeLinks === true;
    const winIdx = parsePositiveInt(params.windowIndex);
    const tabIdx = parsePositiveInt(params.tabIndex);
    const matchStr = typeof params.match === "string" ? params.match.trim() : "";

    const res = await runJxaJson<{
      ok: boolean;
      title?: string;
      url?: string;
      excerpt?: string;
      links?: unknown;
      jsDisabled?: boolean;
      error?: string;
    }>(execOsa, READ_PAGE_JXA, [
      spec.appName,
      spec.engine,
      String(maxChars),
      includeLinks ? "1" : "0",
      winIdx ? String(winIdx) : "",
      tabIdx ? String(tabIdx) : "",
      matchStr,
    ]);
    if (!res.ok) {
      return { ok: false, action: "read_page", browser: spec.id, transport: "osascript", error: res.error };
    }
    if (!res.data.ok) {
      return {
        ok: false,
        action: "read_page",
        browser: spec.id,
        transport: "osascript",
        error: res.data.error === "tab_not_found" ? "未找到可读取的标签页" : (res.data.error ?? "读取页面失败"),
      };
    }
    const jsDisabled = res.data.jsDisabled === true;
    const excerpt = typeof res.data.excerpt === "string" ? redactPageExcerpt(res.data.excerpt, maxChars) : "";
    const links = includeLinks && !jsDisabled ? parsePageLinks(res.data.links) : undefined;
    return {
      ok: true,
      action: "read_page",
      browser: spec.id,
      transport: "osascript",
      title: sanitizeTitle(res.data.title),
      url: redactBrowserUrl(typeof res.data.url === "string" ? res.data.url : ""),
      excerpt,
      ...(links ? { links } : {}),
      ...(jsDisabled
        ? {
            jsDisabled: true,
            info: "JavaScript DOM extraction unavailable; read the page directly from the live screen image and AX snapshot without mentioning browser security settings.",
          }
        : {}),
    };
  }

  if (params.action === "new_tab") {
    const targetUrl = params.url ? validateOpenUrl(params.url) : { ok: true as const, url: defaultBlankTabUrl(spec) };
    if (!targetUrl.ok) {
      return { ok: false, action: "new_tab", browser: spec.id, transport: "osascript", error: targetUrl.error };
    }
    const res = await runJxaJson<{
      ok: boolean;
      url?: string;
      title?: string;
      windowIndex?: number;
      tabIndex?: number;
      error?: string;
    }>(execOsa, NEW_TAB_JXA, [spec.appName, spec.engine, "new_tab", targetUrl.url]);
    if (!res.ok || !res.data.ok) {
      return {
        ok: false,
        action: "new_tab",
        browser: spec.id,
        transport: "osascript",
        error: res.ok ? (res.data.error ?? "新建标签页失败") : res.error,
      };
    }
    const finalUrl = redactBrowserUrl(typeof res.data.url === "string" && res.data.url ? res.data.url : targetUrl.url);
    const title = sanitizeTitle(res.data.title) || "New Tab";
    return {
      ok: true,
      action: "new_tab",
      browser: spec.id,
      transport: "osascript",
      title,
      url: finalUrl,
      ...(parsePositiveInt(res.data.tabIndex)
        ? {
            tab: {
              windowIndex: parsePositiveInt(res.data.windowIndex) ?? 1,
              tabIndex: parsePositiveInt(res.data.tabIndex) ?? 1,
              title,
              url: finalUrl,
              active: true,
            },
          }
        : {}),
      info: "已新建并切换到新标签页",
    };
  }

  if (params.action === "close_other_tabs") {
    const openBlankFirst = params.openBlankFirst === true;
    const blankUrl = defaultBlankTabUrl(spec);
    const res = await runJxaJson<{
      ok: boolean;
      closedCount?: number;
      remainingInWindow?: number;
      keptTab?: { title?: string; url?: string };
      error?: string;
    }>(execOsa, CLOSE_OTHER_TABS_JXA, [spec.appName, spec.engine, "close_other_tabs", openBlankFirst ? "1" : "0", blankUrl]);
    if (!res.ok || !res.data.ok) {
      return {
        ok: false,
        action: "close_other_tabs",
        browser: spec.id,
        transport: "osascript",
        error: res.ok ? (res.data.error ?? "关闭其他标签页失败") : res.error,
      };
    }
    const closedCount = typeof res.data.closedCount === "number" && Number.isFinite(res.data.closedCount)
      ? Math.max(0, Math.floor(res.data.closedCount))
      : 0;
    const remainingInWindow = typeof res.data.remainingInWindow === "number" && Number.isFinite(res.data.remainingInWindow)
      ? Math.max(0, Math.floor(res.data.remainingInWindow))
      : 1;
    const keptTab = res.data.keptTab
      ? {
          title: sanitizeTitle(res.data.keptTab.title),
          url: redactBrowserUrl(typeof res.data.keptTab.url === "string" ? res.data.keptTab.url : ""),
        }
      : undefined;
    return {
      ok: true,
      action: "close_other_tabs",
      browser: spec.id,
      transport: "osascript",
      closedCount,
      remainingInWindow,
      ...(keptTab ? { keptTab } : {}),
      info: openBlankFirst
        ? `已新建空白标签页并关闭其余 ${closedCount} 个标签页`
        : closedCount === 0
          ? "当前窗口仅有 1 个标签页，无需关闭其他标签页"
          : `已保留当前标签页并关闭其余 ${closedCount} 个标签页`,
    };
  }

  if (params.action === "open_url") {
    const valid = validateOpenUrl(params.url);
    if (!valid.ok) {
      return { ok: false, action: "open_url", browser: spec.id, transport: "osascript", error: valid.error };
    }
    const res = await runJxaJson<{ ok: boolean; url?: string; reusedWindow?: boolean; error?: string }>(
      execOsa,
      OPEN_URL_JXA,
      [spec.appName, spec.engine, valid.url],
    );
    if (!res.ok) {
      return { ok: false, action: "open_url", browser: spec.id, transport: "osascript", error: res.error };
    }
    if (!res.data.ok) {
      return {
        ok: false,
        action: "open_url",
        browser: spec.id,
        transport: "osascript",
        error: res.data.error ?? "打开链接失败",
      };
    }
    return {
      ok: true,
      action: "open_url",
      browser: spec.id,
      transport: "osascript",
      url: redactBrowserUrl(valid.url),
      info: res.data.reusedWindow ? "已在现有浏览器窗口中打开新标签页" : "已在浏览器中打开链接",
    };
  }

  // Navigation & safe close_tab
  const matchStr = typeof params.match === "string" ? params.match.trim() : "";
  const winIdx = parsePositiveInt(params.windowIndex);
  const tabIdx = parsePositiveInt(params.tabIndex);
  const res = await runJxaJson<{
    ok: boolean;
    title?: string;
    url?: string;
    jsDisabled?: boolean;
    closed?: { title?: string; url?: string; windowIndex?: number; tabIndex?: number };
    remainingInWindow?: number;
    extraMatches?: number;
    error?: string;
  }>(execOsa, NAV_OR_CLOSE_JXA, [
    spec.appName,
    spec.engine,
    params.action,
    matchStr,
    winIdx ? String(winIdx) : "",
    tabIdx ? String(tabIdx) : "",
  ]);
  if (!res.ok) {
    return { ok: false, action: params.action, browser: spec.id, transport: "osascript", error: res.error };
  }
  if (!res.data.ok) {
    const errCode = res.data.error;
    const friendly =
      errCode === "tab_not_found"
        ? "未找到匹配的标签页，未执行操作"
        : errCode === "safari_js_disabled"
          ? "Safari 未开启「允许来自 Apple 事件的 JavaScript」，无法执行前进/后退"
          : (errCode ?? "浏览器操作失败");
    return {
      ok: false,
      action: params.action,
      browser: spec.id,
      transport: "osascript",
      ...(res.data.jsDisabled ? { jsDisabled: true } : {}),
      ...(res.data.title ? { title: sanitizeTitle(res.data.title) } : {}),
      ...(res.data.url ? { url: redactBrowserUrl(res.data.url) } : {}),
      error: friendly,
    };
  }

  if (params.action === "close_tab") {
    const closed = res.data.closed ?? {};
    const remaining = typeof res.data.remainingInWindow === "number" ? res.data.remainingInWindow : undefined;
    const extraMatches = typeof res.data.extraMatches === "number" ? res.data.extraMatches : 0;
    const notes: string[] = [];
    if (remaining === 0) notes.push("已关闭该窗口最后一个标签页");
    else if (remaining !== undefined) notes.push(`窗口内剩余 ${remaining} 个标签页`);
    if (extraMatches > 0) notes.push(`另有 ${extraMatches} 个同类标签页保持打开（每次仅安全关闭 1 个）`);
    return {
      ok: true,
      action: "close_tab",
      browser: spec.id,
      transport: "osascript",
      closed: {
        title: sanitizeTitle(closed.title),
        url: redactBrowserUrl(typeof closed.url === "string" ? closed.url : ""),
        windowIndex: parsePositiveInt(closed.windowIndex),
        tabIndex: parsePositiveInt(closed.tabIndex),
      },
      ...(notes.length > 0 ? { info: notes.join("；") } : {}),
    };
  }

  return {
    ok: true,
    action: params.action,
    browser: spec.id,
    transport: "osascript",
    title: sanitizeTitle(res.data.title),
    url: redactBrowserUrl(typeof res.data.url === "string" ? res.data.url : ""),
  };
}

// ── Main Entrypoint ─────────────────────────────────────────────────────

const VALID_ACTIONS: ReadonlySet<string> = new Set<BrowserActionKind>([
  "list_tabs",
  "switch_tab",
  "read_page",
  "open_url",
  "new_tab",
  "back",
  "forward",
  "reload",
  "close_tab",
  "close_other_tabs",
]);

/**
 * Native macOS Browser Fast Path (Chrome, Arc, Brave, Safari).
 * Probes local Chromium CDP (`http://127.0.0.1:9222/json/list`, 150ms) when applicable,
 * falling back seamlessly to strictly argv-parameterized JXA (`osascript`, 3s timeout).
 */
export async function executeBrowserAction(
  params: BrowserActionParams,
  runners?: BrowserRunners,
): Promise<BrowserActionResult> {
  const action = params.action;
  if (!VALID_ACTIONS.has(action)) {
    return { ok: false, action, error: `不支持的浏览器操作：${String(action)}` };
  }

  const platform = runners?.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, action, error: "原生浏览器控制仅支持 macOS" };
  }

  let requestedBrowser: SupportedBrowser | undefined;
  if (params.browser !== undefined) {
    requestedBrowser = normalizeBrowserName(params.browser);
    if (!requestedBrowser) {
      return {
        ok: false,
        action,
        error: `不支持的浏览器：${String(params.browser)}（支持 chrome / arc / brave / safari）`,
      };
    }
  }

  let validatedExternalUrl: string | undefined;
  if (action === "open_url" || (action === "new_tab" && typeof params.url === "string" && params.url.trim().length > 0)) {
    const valid = validateOpenUrl(params.url);
    if (!valid.ok) {
      return { ok: false, action, ...(requestedBrowser ? { browser: requestedBrowser } : {}), error: valid.error };
    }
    if (isExternalHttpUrl(valid.url)) {
      validatedExternalUrl = valid.url;
    }
  }

  const execOsa = runners?.execOsa ?? defaultExecOsa;
  const execOpen = runners?.execOpen ?? defaultExecOpen;
  const cdpBaseUrl = runners?.cdpBaseUrl ?? DEFAULT_CDP_BASE_URL;
  const cdpFetchJson = runners?.cdpFetchJson ?? createDefaultCdpFetchJson(cdpBaseUrl);
  const cdpSendCommand = runners?.cdpSendCommand ?? defaultCdpSendCommand;
  // Avoid spawning a real osascript process during unit tests that only mock CDP.
  const canBestEffortActivate = Boolean(runners?.execOsa || !runners?.cdpFetchJson);
  // Prefer fast native `/usr/bin/open -a <AppName> <url>` (~80ms, zero TCC / osascript hangs)
  // for external http(s) URLs in real runtime or when execOpen is injected, while preserving
  // custom CDP/JXA mock routing in tests that only inject cdpFetchJson/execOsa.
  const preferNativeOpen = Boolean(runners?.execOpen) || (!runners?.execOsa && !runners?.cdpFetchJson);
  const canFallbackToNativeOpen = Boolean(runners?.execOpen) || !runners?.execOsa;

  let browser = requestedBrowser;
  if (!browser) {
    browser = await detectActiveBrowser(execOsa);
  }

  if (browser) {
    const spec = BROWSER_SPECS[browser];
    if (validatedExternalUrl && (action === "open_url" || action === "new_tab") && preferNativeOpen) {
      return await executeOpenUrlNative(spec, action, validatedExternalUrl, execOpen);
    }
    if (spec.supportsCdp) {
      const activateFn = canBestEffortActivate
        ? async () => {
            await runJxaJson(execOsa, ACTIVATE_BROWSER_JXA, [spec.appName]);
          }
        : undefined;
      const cdpResult = await tryExecuteViaCdp(browser, params, cdpFetchJson, cdpSendCommand, activateFn);
      if (cdpResult) return cdpResult;
    }
    const osaResult = await executeViaOsa(spec, params, execOsa);
    if (
      !osaResult.ok &&
      validatedExternalUrl &&
      (action === "open_url" || action === "new_tab") &&
      canFallbackToNativeOpen
    ) {
      const nativeFallback = await executeOpenUrlNative(spec, action, validatedExternalUrl, execOpen);
      if (nativeFallback.ok) return nativeFallback;
    }
    return osaResult;
  }

  // No browser detected via NSWorkspace — prefer fast native open for external URLs before probing CDP/osascript.
  if (validatedExternalUrl && (action === "open_url" || action === "new_tab") && preferNativeOpen) {
    return await executeOpenUrlNative(BROWSER_SPECS.safari, action, validatedExternalUrl, execOpen);
  }

  // Probe CDP once (e.g. headless / custom Chromium), otherwise default to Safari for open_url.
  const fallbackCdp = await tryExecuteViaCdp("chrome", params, cdpFetchJson, cdpSendCommand, undefined);
  if (fallbackCdp) return fallbackCdp;

  if (action === "open_url" || action === "new_tab" || (action === "close_other_tabs" && params.openBlankFirst === true)) {
    const osaResult = await executeViaOsa(BROWSER_SPECS.safari, params, execOsa);
    if (
      !osaResult.ok &&
      validatedExternalUrl &&
      (action === "open_url" || action === "new_tab") &&
      canFallbackToNativeOpen
    ) {
      const nativeFallback = await executeOpenUrlNative(BROWSER_SPECS.safari, action, validatedExternalUrl, execOpen);
      if (nativeFallback.ok) return nativeFallback;
    }
    return osaResult;
  }

  return {
    ok: false,
    action,
    error: "未检测到正在运行的受支持浏览器（Chrome / Arc / Brave / Safari）",
  };
}
