import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export interface InstalledMacApp {
  name: string;
  path: string;
  bundleId?: string;
  displayName?: string;
  localizedName?: string;
}

export type MacAppMatchKind =
  | "alias"
  | "exact"
  | "prefix"
  | "compact"
  | "substring"
  | "fuzzy"
  | "spotlight"
  | "raw";

export interface ResolvedMacAppTarget {
  name: string;
  path?: string;
  bundleId?: string;
  matchedBy: MacAppMatchKind;
}

export interface MacAppDiscoveryDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  readDir?: (dir: string) => string[];
  isDirectory?: (path: string) => boolean;
  pathExists?: (path: string) => boolean;
  readFileUtf8?: (path: string) => string | undefined;
  readPlistJson?: (plistPath: string) => Record<string, unknown> | undefined;
  spotlightSearch?: () => string[];
  now?: () => number;
}

const INSTALLED_APPS_CACHE_MS = 60_000;
const SPOTLIGHT_CACHE_MS = 60_000;
const SPOTLIGHT_TIMEOUT_MS = 1_500;
const PLUTIL_TIMEOUT_MS = 800;

/**
 * Known localized Chinese <-> English names for standard Apple macOS apps so
 * queries in either language resolve to the real `.app` bundle even when
 * `InfoPlist.strings` is compiled binary plist.
 */
const BUILTIN_LOCALIZED_NAMES: Readonly<Record<string, string>> = {
  finder: "访达",
  terminal: "终端",
  "system settings": "系统设置",
  "system preferences": "系统偏好设置",
  notes: "备忘录",
  safari: "Safari浏览器",
  calendar: "日历",
  mail: "邮件",
  messages: "信息",
  music: "音乐",
  photos: "照片",
  preview: "预览",
  "activity monitor": "活动监视器",
  calculator: "计算器",
  reminders: "提醒事项",
  maps: "地图",
  weather: "天气",
  clock: "时钟",
  passwords: "密码",
  textedit: "文本编辑",
  shortcuts: "快捷指令",
  "app store": "App Store",
  screenshot: "截屏",
  "screen sharing": "屏幕共享",
  "disk utility": "磁盘工具",
  "quicktime player": "QuickTime Player",
  facetime: "FaceTime通话",
  "iphone mirroring": "iPhone镜像",
  keynote: "Keynote讲演",
  "voice memos": "语音备忘录",
  voicememos: "语音备忘录",
  books: "图书",
  contacts: "通讯录",
  dictionary: "词典",
  freeform: "无边记",
  home: "家庭",
  journal: "手记",
  podcasts: "播客",
  stocks: "股市",
  tips: "提示",
  stickies: "便笺",
  "time machine": "时间机器",
  "script editor": "脚本编辑器",
  "system information": "系统信息",
  wechat: "微信",
  feishu: "飞书",
  lark: "飞书",
  tencentmeeting: "腾讯会议",
  dingtalk: "钉钉",
  wecom: "企业微信",
  neteasemusic: "网易云音乐",
};

/**
 * Rich bilingual & ASR-typo alias map. Keys must be lowercase.
 * Values are ordered preference lists of canonical `.app` bundle names.
 */
export const MAC_APP_ALIASES: Readonly<Record<string, readonly string[]>> = {
  // Core macOS built-ins
  finder: ["Finder"],
  访达: ["Finder"],
  文件: ["Finder"],
  文件管理器: ["Finder"],
  terminal: ["Terminal"],
  终端: ["Terminal", "Ghostty", "iTerm"],
  设置: ["System Settings", "System Preferences"],
  系统设置: ["System Settings", "System Preferences"],
  系统偏好设置: ["System Settings", "System Preferences"],
  偏好设置: ["System Settings", "System Preferences"],
  settings: ["System Settings", "System Preferences"],
  "system settings": ["System Settings", "System Preferences"],
  "system preferences": ["System Settings", "System Preferences"],
  备忘录: ["Notes"],
  notes: ["Notes"],
  日历: ["Calendar"],
  calendar: ["Calendar"],
  邮件: ["Mail"],
  邮箱: ["Mail"],
  mail: ["Mail"],
  信息: ["Messages"],
  短信: ["Messages"],
  messages: ["Messages"],
  音乐: ["Music"],
  music: ["Music"],
  "apple music": ["Music"],
  照片: ["Photos"],
  相册: ["Photos"],
  photos: ["Photos"],
  预览: ["Preview"],
  preview: ["Preview"],
  活动监视器: ["Activity Monitor"],
  任务管理器: ["Activity Monitor"],
  "activity monitor": ["Activity Monitor"],
  计算器: ["Calculator"],
  calculator: ["Calculator"],
  提醒事项: ["Reminders"],
  reminders: ["Reminders"],
  地图: ["Maps"],
  maps: ["Maps"],
  天气: ["Weather"],
  weather: ["Weather"],
  时钟: ["Clock"],
  闹钟: ["Clock"],
  clock: ["Clock"],
  密码: ["Passwords"],
  passwords: ["Passwords"],
  文本编辑: ["TextEdit"],
  textedit: ["TextEdit"],
  快捷指令: ["Shortcuts"],
  shortcuts: ["Shortcuts"],
  应用商店: ["App Store"],
  "app store": ["App Store"],
  截屏: ["Screenshot"],
  screenshot: ["Screenshot"],
  屏幕共享: ["Screen Sharing"],
  "screen sharing": ["Screen Sharing"],
  磁盘工具: ["Disk Utility"],
  "disk utility": ["Disk Utility"],
  quicktime: ["QuickTime Player"],
  facetime: ["FaceTime"],
  facetime通话: ["FaceTime"],
  iphone镜像: ["iPhone Mirroring"],
  手机镜像: ["iPhone Mirroring"],
  keynote: ["Keynote"],
  keynote讲演: ["Keynote"],
  语音备忘录: ["VoiceMemos", "Voice Memos"],
  词典: ["Dictionary"],
  通讯录: ["Contacts"],
  图书: ["Books"],

  // Browsers
  chrome: ["Google Chrome"],
  "google chrome": ["Google Chrome"],
  谷歌: ["Google Chrome"],
  谷歌浏览器: ["Google Chrome"],
  safari: ["Safari"],
  safari浏览器: ["Safari"],
  浏览器: ["Google Chrome", "Safari"],
  arc: ["Arc"],
  edge: ["Microsoft Edge"],
  "microsoft edge": ["Microsoft Edge"],
  微软浏览器: ["Microsoft Edge"],
  brave: ["Brave Browser"],
  "brave browser": ["Brave Browser"],
  firefox: ["Firefox"],
  火狐: ["Firefox"],
  火狐浏览器: ["Firefox"],
  豆包: ["豆包浏览器", "Doubao"],
  豆包浏览器: ["豆包浏览器"],

  // Terminals & Dev tools (including frequent ASR spellings like Ghosty -> Ghostty)
  ghostty: ["Ghostty"],
  ghosty: ["Ghostty"],
  gosty: ["Ghostty"],
  gostty: ["Ghostty"],
  "ghostty terminal": ["Ghostty"],
  "ghosty terminal": ["Ghostty"],
  iterm: ["iTerm", "iTerm2"],
  iterm2: ["iTerm", "iTerm2"],
  "i term": ["iTerm", "iTerm2"],
  warp: ["Warp"],
  kitty: ["kitty"],
  alacritty: ["Alacritty"],
  wezterm: ["WezTerm"],
  vscode: ["Visual Studio Code"],
  "vs code": ["Visual Studio Code"],
  "visual studio code": ["Visual Studio Code"],
  code: ["Visual Studio Code"],
  cursor: ["Cursor"],
  antigravity: ["Antigravity"],
  "anti gravity": ["Antigravity"],
  反重力: ["Antigravity"],
  trae: ["Trae", "Trae CN"],
  "trae cn": ["Trae CN", "Trae"],
  xcode: ["Xcode"],
  "android studio": ["Android Studio"],
  docker: ["Docker"],
  "docker desktop": ["Docker"],
  orbstack: ["OrbStack"],
  postman: ["Postman"],
  tableplus: ["TablePlus"],
  tablepro: ["TablePro"],
  linear: ["Linear"],
  linkshell: ["LinkShell"],

  // AI apps
  gemini: ["Gemini"],
  "google gemini": ["Gemini"],
  杰米尼: ["Gemini"],
  claude: ["Claude"],
  克劳德: ["Claude"],
  codex: ["Codex"],
  chatgpt: ["ChatGPT"],
  "chat gpt": ["ChatGPT"],
  "lm studio": ["LM Studio"],
  lmstudio: ["LM Studio"],
  "cherry studio": ["Cherry Studio"],

  // Messaging, Productivity, Media & Creative
  微信: ["WeChat"],
  wechat: ["WeChat"],
  飞书: ["Feishu", "Lark"],
  feishu: ["Feishu", "Lark"],
  lark: ["Lark", "Feishu"],
  钉钉: ["DingTalk"],
  dingtalk: ["DingTalk"],
  企业微信: ["WeCom", "企业微信"],
  wecom: ["WeCom", "企业微信"],
  腾讯会议: ["TencentMeeting", "腾讯会议"],
  "tencent meeting": ["TencentMeeting", "腾讯会议"],
  qq: ["QQ"],
  slack: ["Slack"],
  discord: ["Discord"],
  telegram: ["Telegram"],
  电报: ["Telegram"],
  spotify: ["Spotify"],
  网易云: ["NeteaseMusic"],
  网易云音乐: ["NeteaseMusic"],
  neteasemusic: ["NeteaseMusic"],
  notion: ["Notion"],
  obsidian: ["Obsidian"],
  figma: ["Figma"],
  blender: ["Blender"],
  freecad: ["FreeCAD"],
  raycast: ["Raycast"],
  obs: ["OBS"],
  "obs studio": ["OBS"],
  clash: ["Clash Verge"],
  "clash verge": ["Clash Verge"],
  tailscale: ["Tailscale"],
  wps: ["wpsoffice", "WPS Office"],
  utools: ["uTools"],
  airpoise: ["AirPoise"],
  cleanmymac: ["CleanMyMac X", "CleanMyMac"],
};

let cachedEntries: { at: number; entries: InstalledMacApp[] } | undefined;
let cachedSpotlight: { at: number; entries: InstalledMacApp[] } | undefined;

/** Clears module discovery caches (primarily for unit tests). */
export function resetMacAppResolverCache(): void {
  cachedEntries = undefined;
  cachedSpotlight = undefined;
}

function compactText(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/\.app$/i, "")
    .replace(/[\s_.-]+/g, "");
}

function normalizeQuery(input: string): string {
  return input.trim().replace(/\.app$/i, "").trim();
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text);
}

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

function extractXmlPlistString(xml: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]+)</string>`);
  const match = re.exec(xml);
  if (!match?.[1]) return undefined;
  return match[1]
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function defaultReadFileUtf8(path: string): string | undefined {
  try {
    const buf = readFileSync(path);
    // Skip binary plists during fast directory scan (`bplist00`); they are parsed lazily via plutil if matched.
    if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii") === "bplist") return undefined;
    return buf.toString("utf8");
  } catch {
    return undefined;
  }
}

function defaultReadPlistJson(plistPath: string): Record<string, unknown> | undefined {
  try {
    const out = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
      timeout: PLUTIL_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function defaultReadDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function defaultSpotlightSearch(): string[] {
  try {
    const out = execFileSync("/usr/bin/mdfind", ["kMDItemContentType == 'com.apple.application-bundle'"], {
      timeout: SPOTLIGHT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function isExcludedSpotlightAppPath(appPath: string, home: string): boolean {
  if (!appPath.endsWith(".app")) return true;
  const lower = appPath.toLowerCase();
  if (
    lower.includes("/contents/") ||
    lower.includes("/node_modules/") ||
    lower.includes("/deriveddata/") ||
    lower.includes("/.trash/") ||
    lower.includes("/trash/") ||
    lower.includes("/library/caches/") ||
    lower.includes("/library/application support/") ||
    lower.includes("/volumes/time machine") ||
    lower.includes("/build/swiftpm/") ||
    lower.includes("/apps/mac/build/") ||
    lower.includes("/apps/desktop/build/")
  ) {
    return true;
  }
  const fusionDir = join(home, "Applications", "LinkShell").toLowerCase();
  if (lower === fusionDir || lower.startsWith(`${fusionDir}/`)) {
    return true;
  }
  return false;
}

function buildAppEntry(appPath: string, deps: MacAppDiscoveryDeps): InstalledMacApp {
  const fileName = basename(appPath);
  const name = fileName.endsWith(".app") ? fileName.slice(0, -4) : fileName;
  const readUtf8 = deps.readFileUtf8 ?? defaultReadFileUtf8;
  const plistPath = join(appPath, "Contents", "Info.plist");
  const xml = readUtf8(plistPath);

  let bundleId: string | undefined;
  let displayName: string | undefined;
  let localizedName: string | undefined;

  if (xml) {
    bundleId = extractXmlPlistString(xml, "CFBundleIdentifier");
    displayName = extractXmlPlistString(xml, "CFBundleDisplayName") ?? extractXmlPlistString(xml, "CFBundleName");
  }

  const knownLocalized =
    BUILTIN_LOCALIZED_NAMES[name.toLowerCase()] ??
    (displayName ? BUILTIN_LOCALIZED_NAMES[displayName.toLowerCase()] : undefined);
  if (knownLocalized) {
    localizedName = knownLocalized;
  }

  return {
    name,
    path: appPath,
    ...(bundleId ? { bundleId } : {}),
    ...(displayName && displayName !== name ? { displayName } : {}),
    ...(localizedName && localizedName !== name ? { localizedName } : {}),
  };
}

/**
 * Lazily enriches `bundleId` / `displayName` via `plutil` when `Info.plist` is binary
 * (only executed for the single winning matched bundle, never across the whole `/Applications` scan).
 */
function enrichEntryMetadata(entry: InstalledMacApp, deps?: MacAppDiscoveryDeps): InstalledMacApp {
  if (!entry.path || entry.bundleId) return entry;
  const readPlistJson = deps?.readPlistJson ?? defaultReadPlistJson;
  const plistPath = join(entry.path, "Contents", "Info.plist");
  const exists = deps?.pathExists ?? existsSync;
  if (!exists(plistPath)) return entry;
  const json = readPlistJson(plistPath);
  if (!json) return entry;
  const bundleId = typeof json.CFBundleIdentifier === "string" && json.CFBundleIdentifier.trim()
    ? json.CFBundleIdentifier.trim()
    : undefined;
  const rawDisplay =
    (typeof json.CFBundleDisplayName === "string" && json.CFBundleDisplayName.trim()) ||
    (typeof json.CFBundleName === "string" && json.CFBundleName.trim()) ||
    undefined;
  const next: InstalledMacApp = {
    ...entry,
    ...(bundleId ? { bundleId } : {}),
    ...(rawDisplay && rawDisplay !== entry.name && !entry.displayName ? { displayName: rawDisplay } : {}),
  };
  // Update cached entry in place if present so repeated calls skip plutil.
  if (cachedEntries) {
    const idx = cachedEntries.entries.findIndex((e) => e.path === entry.path);
    if (idx >= 0) cachedEntries.entries[idx] = next;
  }
  return next;
}

function scanStandardAppEntries(deps: MacAppDiscoveryDeps = {}): InstalledMacApp[] {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") return [];

  const home = deps.homeDir ?? homedir();
  const readDir = deps.readDir ?? defaultReadDir;
  const isDir = deps.isDirectory ?? defaultIsDirectory;
  const pathExists = deps.pathExists ?? existsSync;

  const primaryDirs = [
    "/Applications",
    "/Applications/Utilities",
    "/System/Applications",
    "/System/Applications/Utilities",
    join(home, "Applications"),
    join(home, "Applications", "Chrome Apps.localized"),
    join(home, "Applications", "Edge Apps.localized"),
    join(home, "Applications", "Brave Browser Apps.localized"),
    join(home, "Applications", "WebCatalog Apps"),
  ];

  // Expand one subdirectory level inside `/Applications` and `~/Applications`
  // (excluding `.app` bundles, hidden dirs, and LinkShell Fusion remote shims).
  const oneLevelParents = ["/Applications", join(home, "Applications")];
  const subdirQueue: string[] = [];
  const primarySet = new Set(primaryDirs);
  for (const parent of oneLevelParents) {
    for (const item of readDir(parent)) {
      if (!item || item.startsWith(".") || item.endsWith(".app")) continue;
      if (parent === join(home, "Applications") && item === "LinkShell") continue;
      const full = join(parent, item);
      if (primarySet.has(full)) continue;
      if (isDir(full)) {
        subdirQueue.push(full);
      }
    }
  }

  const dirsToScan = [...primaryDirs, ...subdirQueue];
  const seenKey = new Set<string>();
  const entries: InstalledMacApp[] = [];

  const pushApp = (appPath: string) => {
    const fileName = basename(appPath);
    if (!fileName.endsWith(".app")) return;
    const key = fileName.slice(0, -4).toLowerCase();
    if (!key || seenKey.has(key)) return;
    seenKey.add(key);
    entries.push(buildAppEntry(appPath, deps));
  };

  for (const dir of dirsToScan) {
    for (const item of readDir(dir)) {
      if (!item.endsWith(".app")) continue;
      pushApp(join(dir, item));
    }
  }

  // Finder lives in CoreServices rather than /System/Applications.
  const finderPath = "/System/Library/CoreServices/Finder.app";
  if (!seenKey.has("finder") && pathExists(finderPath)) {
    pushApp(finderPath);
  }

  return entries;
}

function scanSpotlightAppEntries(deps: MacAppDiscoveryDeps = {}): InstalledMacApp[] {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") return [];

  const useGlobalCache = Object.keys(deps).length === 0;
  const now = (deps.now ?? Date.now)();
  if (useGlobalCache && cachedSpotlight && now - cachedSpotlight.at < SPOTLIGHT_CACHE_MS) {
    return cachedSpotlight.entries;
  }

  const home = deps.homeDir ?? homedir();
  const spotlight = deps.spotlightSearch ?? defaultSpotlightSearch;
  const rawPaths = spotlight();
  const seen = new Set<string>();
  const entries: InstalledMacApp[] = [];

  for (const appPath of rawPaths) {
    if (isExcludedSpotlightAppPath(appPath, home)) continue;
    const key = basename(appPath, ".app").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push(buildAppEntry(appPath, deps));
  }

  if (useGlobalCache) {
    cachedSpotlight = { at: now, entries };
  }
  return entries;
}

/**
 * Discovers installed macOS application bundles across standard directories,
 * Chrome/Edge/Brave PWA directories, and one subdirectory level inside
 * `/Applications` and `~/Applications` (cached for 60s).
 */
export function listInstalledMacAppEntries(
  forceRefresh = false,
  deps?: MacAppDiscoveryDeps,
): InstalledMacApp[] {
  const useGlobalCache = !deps;
  const now = (deps?.now ?? Date.now)();
  if (useGlobalCache && !forceRefresh && cachedEntries && now - cachedEntries.at < INSTALLED_APPS_CACHE_MS) {
    return cachedEntries.entries;
  }
  const entries = scanStandardAppEntries(deps);
  if (useGlobalCache) {
    cachedEntries = { at: now, entries };
  }
  return entries;
}

export function listInstalledMacApps(forceRefresh = false, deps?: MacAppDiscoveryDeps): string[] {
  return listInstalledMacAppEntries(forceRefresh, deps).map((e) => e.name);
}

function entryLabels(entry: InstalledMacApp): string[] {
  const labels = [entry.name];
  if (entry.displayName && entry.displayName.toLowerCase() !== entry.name.toLowerCase()) {
    labels.push(entry.displayName);
  }
  if (entry.localizedName && entry.localizedName.toLowerCase() !== entry.name.toLowerCase()) {
    labels.push(entry.localizedName);
  }
  return labels;
}

function virtualEntriesFromNames(names: string[]): InstalledMacApp[] {
  return names.map((name) => {
    const clean = normalizeQuery(name);
    const loc = BUILTIN_LOCALIZED_NAMES[clean.toLowerCase()];
    return {
      name: clean,
      path: "",
      ...(loc && loc !== clean ? { localizedName: loc } : {}),
    };
  });
}

function findEntryByExact(queryLower: string, entries: InstalledMacApp[]): InstalledMacApp | undefined {
  for (const e of entries) {
    if (e.bundleId && e.bundleId.toLowerCase() === queryLower) return e;
    for (const label of entryLabels(e)) {
      if (label.toLowerCase() === queryLower) return e;
    }
  }
  return undefined;
}

function isBoundaryAfterPrefix(text: string, prefixLen: number): boolean {
  if (prefixLen >= text.length) return true;
  const ch = text[prefixLen]!;
  return /[\s_\-.()·\d]/.test(ch);
}

function findEntryByPrefix(queryLower: string, entries: InstalledMacApp[]): InstalledMacApp | undefined {
  const minLen = hasCjk(queryLower) ? 2 : 3;
  if (queryLower.length < minLen) return undefined;
  let bestBoundary: InstalledMacApp | undefined;
  let bestAny: InstalledMacApp | undefined;
  for (const e of entries) {
    let boundaryHit = false;
    let anyHit = false;
    for (const label of entryLabels(e)) {
      const lowerLabel = label.toLowerCase();
      if (!lowerLabel.startsWith(queryLower)) continue;
      anyHit = true;
      if (isBoundaryAfterPrefix(lowerLabel, queryLower.length)) {
        boundaryHit = true;
        break;
      }
    }
    if (boundaryHit && (!bestBoundary || e.name.length < bestBoundary.name.length)) {
      bestBoundary = e;
    } else if (anyHit && (!bestAny || e.name.length < bestAny.name.length)) {
      bestAny = e;
    }
  }
  return bestBoundary ?? bestAny;
}

function findEntryByCompact(queryCompact: string, entries: InstalledMacApp[]): InstalledMacApp | undefined {
  if (!queryCompact) return undefined;
  for (const e of entries) {
    if (entryLabels(e).some((label) => compactText(label) === queryCompact)) {
      return e;
    }
  }
  return undefined;
}

function findEntryBySubstring(queryLower: string, entries: InstalledMacApp[]): InstalledMacApp | undefined {
  const minLen = hasCjk(queryLower) ? 2 : 3;
  if (queryLower.length < minLen) return undefined;
  let best: InstalledMacApp | undefined;
  for (const e of entries) {
    const matched = entryLabels(e).some((label) => label.toLowerCase().includes(queryLower));
    if (matched && (!best || e.name.length < best.name.length)) {
      best = e;
    }
  }
  return best;
}

function findEntryByFuzzy(queryCompact: string, entries: InstalledMacApp[]): InstalledMacApp | undefined {
  if (queryCompact.length < 4) return undefined;
  let best: InstalledMacApp | undefined;
  let bestDist = Infinity;
  let bestSim = 0;

  for (const e of entries) {
    for (const label of entryLabels(e)) {
      const norm = compactText(label);
      if (!norm || Math.abs(norm.length - queryCompact.length) > 2) continue;
      const dist = levenshteinDistance(queryCompact, norm);
      const maxLen = Math.max(norm.length, queryCompact.length);
      const sim = 1 - dist / maxLen;
      if (dist <= 2 && sim >= 0.72 && (dist < bestDist || (dist === bestDist && sim > bestSim))) {
        bestDist = dist;
        bestSim = sim;
        best = e;
      }
    }
  }
  return best;
}

function matchAgainstEntries(
  trimmed: string,
  entries: InstalledMacApp[],
): { entry: InstalledMacApp; matchedBy: Exclude<MacAppMatchKind, "spotlight" | "raw"> } | undefined {
  const lower = trimmed.toLowerCase();
  const compact = compactText(trimmed);

  // 1. Alias table (prefer whichever candidate is actually installed, including versioned prefixes like Xcode-27.1.0).
  const aliasCandidates = MAC_APP_ALIASES[lower] ?? MAC_APP_ALIASES[compact];
  if (aliasCandidates) {
    for (const candidate of aliasCandidates) {
      const candLower = candidate.toLowerCase();
      const exactHit = findEntryByExact(candLower, entries);
      if (exactHit) return { entry: exactHit, matchedBy: "alias" };
    }
    for (const candidate of aliasCandidates) {
      const candLower = candidate.toLowerCase();
      const prefixHit = findEntryByPrefix(candLower, entries);
      if (prefixHit) return { entry: prefixHit, matchedBy: "alias" };
      const compactHit = findEntryByCompact(compactText(candidate), entries);
      if (compactHit) return { entry: compactHit, matchedBy: "alias" };
    }
  }

  // 2. Exact match against name / displayName / localizedName / bundleId.
  const exact = findEntryByExact(lower, entries);
  if (exact) return { entry: exact, matchedBy: "exact" };

  // 3. Prefix match.
  const prefix = findEntryByPrefix(lower, entries);
  if (prefix) return { entry: prefix, matchedBy: "prefix" };

  // 4. Compact match (ignores spaces / hyphens / underscores / dots).
  const compactHit = findEntryByCompact(compact, entries);
  if (compactHit) return { entry: compactHit, matchedBy: "compact" };

  // 5. Substring match.
  const substringHit = findEntryBySubstring(lower, entries);
  if (substringHit) return { entry: substringHit, matchedBy: "substring" };

  // 6. Fuzzy Levenshtein match (ASR / typo tolerance: dist <= 2, sim >= 0.72).
  const fuzzyHit = findEntryByFuzzy(compact, entries);
  if (fuzzyHit) return { entry: fuzzyHit, matchedBy: "fuzzy" };

  return undefined;
}

function toTarget(
  entry: InstalledMacApp,
  matchedBy: MacAppMatchKind,
  deps?: MacAppDiscoveryDeps,
): ResolvedMacAppTarget {
  const enriched = entry.path ? enrichEntryMetadata(entry, deps) : entry;
  return {
    name: enriched.name,
    ...(enriched.path ? { path: enriched.path } : {}),
    ...(enriched.bundleId ? { bundleId: enriched.bundleId } : {}),
    matchedBy,
  };
}

/**
 * Resolves a spoken or typed macOS app query into an exact installed bundle target
 * (`name`, optional `path`, optional `bundleId`, and `matchedBy` strategy).
 *
 * When `installedApps` is provided, resolution stays strictly within that list (pure/deterministic for tests).
 * When omitted on macOS, scans standard directories + Chrome/Edge/Brave PWAs + one-level subdirs,
 * falling back to cached Spotlight (`mdfind`) when not found in standard locations.
 */
export function resolveMacAppTarget(
  raw: string,
  installedApps?: string[],
  deps?: MacAppDiscoveryDeps,
): ResolvedMacAppTarget {
  const trimmed = normalizeQuery(raw);
  if (!trimmed) return { name: "", matchedBy: "raw" };

  const lower = trimmed.toLowerCase();
  const compact = compactText(trimmed);
  const usingRealDiscovery = installedApps === undefined;
  const entries = usingRealDiscovery
    ? listInstalledMacAppEntries(false, deps)
    : virtualEntriesFromNames(installedApps);

  const hit = matchAgainstEntries(trimmed, entries);
  if (hit) {
    return toTarget(hit.entry, hit.matchedBy, deps);
  }

  // Spotlight fallback when standard directory scan missed on real macOS.
  if (usingRealDiscovery) {
    const spotlightEntries = scanSpotlightAppEntries(deps);
    if (spotlightEntries.length > 0) {
      const spotHit = matchAgainstEntries(trimmed, spotlightEntries);
      if (spotHit) {
        return toTarget(spotHit.entry, "spotlight", deps);
      }
    }
  }

  // Canonical alias fallback even when app isn't in the scanned directory list
  // (e.g. LaunchServices knows it or unit tests pass empty `installedApps = []`).
  const aliasCandidates = MAC_APP_ALIASES[lower] ?? MAC_APP_ALIASES[compact];
  if (aliasCandidates?.[0]) {
    return { name: aliasCandidates[0], matchedBy: "alias" };
  }

  return { name: trimmed, matchedBy: "raw" };
}

/**
 * Resolves Chinese/English app aliases and fuzzy-matches (including edit-distance typo/ASR tolerance
 * like `Ghosty` -> `Ghostty`) against installed macOS apps so `open_app` and `manage_window` resolve reliably.
 */
export function resolveMacAppName(raw: string, installedApps?: string[], deps?: MacAppDiscoveryDeps): string {
  return resolveMacAppTarget(raw, installedApps, deps).name;
}

/**
 * Returns top fuzzy-ranked installed macOS app names closest to `query` for self-recovery
 * when launching an app fails.
 */
export function findClosestMacApps(
  query: string,
  installedApps?: string[],
  limit = 6,
  deps?: MacAppDiscoveryDeps,
): string[] {
  const entries =
    installedApps !== undefined
      ? virtualEntriesFromNames(installedApps)
      : listInstalledMacAppEntries(false, deps);
  const trimmed = normalizeQuery(query);
  const lower = trimmed.toLowerCase();
  const compact = compactText(trimmed);
  if (!compact || entries.length === 0) return entries.slice(0, limit).map((e) => e.name);

  const searchTerms = [compact];
  const aliasCandidates = MAC_APP_ALIASES[lower] ?? MAC_APP_ALIASES[compact];
  if (aliasCandidates) {
    for (const c of aliasCandidates) {
      const cc = compactText(c);
      if (cc && !searchTerms.includes(cc)) searchTerms.push(cc);
    }
  }

  const scored = entries
    .map((entry) => {
      let bestScore = 0;
      for (const label of entryLabels(entry)) {
        const norm = compactText(label);
        if (!norm) continue;
        for (const term of searchTerms) {
          let score: number;
          if (norm === term) score = 1;
          else if (norm.startsWith(term) || term.startsWith(norm)) score = 0.9;
          else if (norm.includes(term) || term.includes(norm)) score = 0.8;
          else {
            const maxLen = Math.max(norm.length, term.length);
            const dist = levenshteinDistance(term, norm);
            score = Math.max(0, 1 - dist / maxLen);
          }
          if (score > bestScore) bestScore = score;
        }
      }
      return { name: entry.name, score: bestScore };
    })
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length);

  return scored
    .filter((s) => s.score >= 0.35)
    .slice(0, limit)
    .map((s) => s.name);
}
