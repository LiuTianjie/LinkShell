import type { BrainToolCall } from "./adapters/types.js";

export type FastCommandDedupGroup =
  | "open_app"
  | "fullscreen"
  | "exit_fullscreen"
  | "window_left"
  | "window_right"
  | "window_max"
  | "window_minimize"
  | "window_close"
  | "scroll_down"
  | "scroll_up"
  | "canvas_clear"
  | "canvas_move"
  | "zoom_in"
  | "zoom_out"
  | "volume_mute"
  | "volume_unmute"
  | "volume_up"
  | "volume_down"
  | "media_play_pause"
  | "media_next"
  | "media_previous";

export type FastCanvasAnchor =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "top-center"
  | "bottom-center"
  | "center-left"
  | "center-right"
  | "center";

export interface FastDesktopCommand {
  name: string;
  args: Record<string, unknown>;
  dedupGroup: FastCommandDedupGroup;
  /** Stable per-turn key (e.g. `open_app:ghostty`, `fullscreen`, `canvas_move:top-right`) for streaming dedup. */
  dedupKey: string;
  /** Optional normalized target (canonical app name or anchor) for precise cloud-call deduplication. */
  dedupTarget?: string;
  label: string;
}

export interface FastCommandMatchOptions {
  /** Active desktop canvas object IDs; single-object canvas anchor moves fire ONLY when length === 1. */
  activeCanvasIds?: readonly string[];
  /** When true, also evaluate the trailing unfinished clause (used on final transcript / steer / speechEnd). */
  includeTrailing?: boolean;
}

const CN_COUNT_MAP: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  "1": 1,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  "8": 8,
};

/** Whitelisted, unambiguous macOS apps safe for zero-latency speculative open/close. */
const KNOWN_FAST_APPS: Readonly<Record<string, string>> = {
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  谷歌: "Google Chrome",
  谷歌浏览器: "Google Chrome",
  ghostty: "Ghostty",
  ghosty: "Ghostty",
  gosty: "Ghostty",
  gostty: "Ghostty",
  terminal: "Terminal",
  终端: "Terminal",
  iterm: "iTerm",
  iterm2: "iTerm",
  "i term": "iTerm",
  warp: "Warp",
  kitty: "kitty",
  alacritty: "Alacritty",
  wezterm: "WezTerm",
  arc: "Arc",
  edge: "Microsoft Edge",
  "microsoft edge": "Microsoft Edge",
  微软浏览器: "Microsoft Edge",
  brave: "Brave Browser",
  "brave browser": "Brave Browser",
  firefox: "Firefox",
  火狐: "Firefox",
  火狐浏览器: "Firefox",
  wechat: "WeChat",
  微信: "WeChat",
  feishu: "Feishu",
  lark: "Feishu",
  飞书: "Feishu",
  antigravity: "Antigravity",
  "anti gravity": "Antigravity",
  反重力: "Antigravity",
  codex: "Codex",
  cursor: "Cursor",
  safari: "Safari",
  safari浏览器: "Safari",
  finder: "Finder",
  访达: "Finder",
  mail: "Mail",
  邮件: "Mail",
  邮箱: "Mail",
  notes: "Notes",
  备忘录: "Notes",
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code",
  "visual studio code": "Visual Studio Code",
  slack: "Slack",
  blender: "Blender",
  figma: "Figma",
  settings: "System Settings",
  "system settings": "System Settings",
  "system preferences": "System Settings",
  设置: "System Settings",
  系统设置: "System Settings",
  系统偏好设置: "System Settings",
};

const CANVAS_ANCHOR_ALIASES: Readonly<Record<string, FastCanvasAnchor>> = {
  "top-left": "top-left",
  top_left: "top-left",
  topleft: "top-left",
  左上角: "top-left",
  左上: "top-left",
  左上方: "top-left",
  "top-right": "top-right",
  top_right: "top-right",
  topright: "top-right",
  右上角: "top-right",
  右上: "top-right",
  右上方: "top-right",
  "bottom-left": "bottom-left",
  bottom_left: "bottom-left",
  bottomleft: "bottom-left",
  左下角: "bottom-left",
  左下: "bottom-left",
  左下方: "bottom-left",
  "bottom-right": "bottom-right",
  bottom_right: "bottom-right",
  bottomright: "bottom-right",
  右下角: "bottom-right",
  右下: "bottom-right",
  右下方: "bottom-right",
  "top-center": "top-center",
  top_center: "top-center",
  topcenter: "top-center",
  正上方: "top-center",
  顶部: "top-center",
  最上面: "top-center",
  上方: "top-center",
  "bottom-center": "bottom-center",
  bottom_center: "bottom-center",
  bottomcenter: "bottom-center",
  正下方: "bottom-center",
  底部: "bottom-center",
  最下面: "bottom-center",
  下方: "bottom-center",
  "center-left": "center-left",
  center_left: "center-left",
  centerleft: "center-left",
  left: "center-left",
  左边: "center-left",
  最左边: "center-left",
  左侧: "center-left",
  左面: "center-left",
  "center-right": "center-right",
  center_right: "center-right",
  centerright: "center-right",
  right: "center-right",
  右边: "center-right",
  最右边: "center-right",
  右侧: "center-right",
  右面: "center-right",
  center: "center",
  middle: "center",
  中间: "center",
  正中间: "center",
  正中: "center",
  居中: "center",
  屏幕中间: "center",
};

const NEGATION_RE =
  /(?:不要|别再?|不用|不必|先别|千万别|千万不要|不想|不能|没让你|\bdon'?t\b|\bdo\s+not\b|\bnever\b)/i;

const PROFILE_QUALIFIER_RE =
  /(?:账号|账户|资料|配置|档案|分身|小号|\bprofile\b|\baccount\b)/i;

const FILLER_CLAUSE_RE =
  /^(?:你好|嗨|喂|那个|呃|嗯|哎|哦|对了|麻烦(?:你)?一下|请问|帮我一下|好的?|行|来|来吧|hey|hi|ok|okay)$/i;

const CONJUNCTION_LEADING_RE = /^(?:然后|并且|接着|再|并|而且|顺便|还有|以及)+/;

const CLAUSE_BOUNDARY_RE =
  /[，,。；;！!？?\n]+|然后|并且|接着|(?<!不要)(?<!不能)(?<!不想)(?<!不必)(?<!不用)(?<![不别没无勿])再(?!见|说|看|等)|(?<![合一相])并(?!不|非|列|行|排|肩)/g;

const SORTED_FAST_APP_KEYS = Object.keys(KNOWN_FAST_APPS).sort((a, b) => b.length - a.length);

const LEAD_OPEN_PREFIX_RE =
  /^(?:(?:请|麻烦(?:你)?|帮我|给我|先|现在|立刻|马上|顺便|也)\s*)*(?:(?:打开|切到|切换到|切换|启动|唤起|调出)(?:一下)?\s*|(?:open|switch\s+to|launch)\s+)(?:(?:一下|一个|这个|那个|我的|我电脑上的|电脑上的|桌面上?的|刚才(?:那个)?|my\b|the\b)\s*)*/i;

const TRAILING_APP_QUALIFIER_RE =
  /^(?:\s*(?:终端|浏览器|应用|软件|窗口|程序|一下|\bterminal\b|\bbrowser\b|\bapp\b))+/i;

const NEXT_CLAUSE_STARTER_RE =
  /^(?:看|查|帮|给|去|把|搜|画|问|回|找|写|发|跑|点|全屏|铺满|放|移|靠左|靠右|最大化|最小化|退出|关闭|关掉|往下|往上|向下|向上|清空|清除|放大|缩小|调大|调小|静音|切歌|打开|启动|切到|切换)/;

const NEXT_ENGLISH_STARTER_RE =
  /^(?:and|then|check|search|go|show|open|close|full\s*screen|maximize|minimize|scroll|click|draw)\b/i;

function isAsciiAlphaNum(ch: string | undefined): boolean {
  return Boolean(ch && /[a-z0-9]/i.test(ch));
}

function trySplitLeadOpenAppClause(
  rawSegment: string,
  hasTrailingWhitespace: boolean,
): { lead: string; rest: string } | undefined {
  const trimmed = rawSegment.trim();
  if (!trimmed || PROFILE_QUALIFIER_RE.test(trimmed)) return undefined;
  const prefixMatch = LEAD_OPEN_PREFIX_RE.exec(trimmed);
  if (!prefixMatch) return undefined;

  const appStart = prefixMatch[0].length;
  const afterPrefix = trimmed.slice(appStart);
  const afterPrefixLower = afterPrefix.toLowerCase();
  let matchedAppLen = 0;
  for (const key of SORTED_FAST_APP_KEYS) {
    if (!afterPrefixLower.startsWith(key)) continue;
    const endChar = key[key.length - 1];
    const nextChar = afterPrefix[key.length];
    if (isAsciiAlphaNum(endChar) && isAsciiAlphaNum(nextChar)) continue;
    matchedAppLen = key.length;
    break;
  }
  if (matchedAppLen === 0) return undefined;

  let endIdx = appStart + matchedAppLen;
  const qualMatch = TRAILING_APP_QUALIFIER_RE.exec(trimmed.slice(endIdx));
  if (qualMatch) {
    endIdx += qualMatch[0].length;
  }

  const lead = trimmed.slice(0, endIdx).trim();
  const after = trimmed.slice(endIdx);
  if (!after) {
    return hasTrailingWhitespace ? { lead, rest: "" } : undefined;
  }
  const rest = after.trimStart();
  if (!rest) {
    return hasTrailingWhitespace ? { lead, rest: "" } : undefined;
  }
  if (NEXT_CLAUSE_STARTER_RE.test(rest)) {
    return { lead, rest };
  }
  if (/^\s/.test(after) && NEXT_ENGLISH_STARTER_RE.test(rest)) {
    return { lead, rest };
  }
  return undefined;
}

function parseRepeatCount(raw: string | undefined, fallback = 2): number {
  if (!raw) return fallback;
  const n = CN_COUNT_MAP[raw.trim()];
  return n ? Math.min(8, Math.max(1, n)) : fallback;
}

function normalizeUtterance(raw: string): string {
  return raw
    .trim()
    .replace(/^[\s，,。\.！!？?、；;：:]+|[\s，,。\.！!？?、；;：:]+$/g, "")
    .replace(/(?:啊|呀|吧|呢|哈|哦|嗯|啦)+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveKnownFastApp(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .replace(/^["'「『《【]+|["'」』》】]+$/g, "")
    .replace(/\.app$/i, "")
    .replace(/^(?:(?:一下|一个|这个|那个|我的|我电脑上的|电脑上的|桌面上?的|刚才(?:那个)?|my\b|the\b)\s*)+/gi, "")
    .replace(/(?:这个|那个|一下|应用|软件|窗口|程序|\bapp\b)+$/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!cleaned) return undefined;
  const direct = KNOWN_FAST_APPS[cleaned];
  if (direct) return direct;
  // Fallback: strip trailing generic category qualifiers (e.g. "Ghostty 终端", "Chrome 浏览器", "Ghostty terminal")
  // only after direct lookup misses so bare "终端" still resolves to "Terminal".
  const withoutCategory = cleaned
    .replace(/\s*(?:终端|浏览器|\bterminal\b|\bbrowser\b)+$/gi, "")
    .trim();
  if (!withoutCategory || withoutCategory === cleaned) return undefined;
  return KNOWN_FAST_APPS[withoutCategory];
}

function resolveFastCanvasAnchor(raw: unknown): FastCanvasAnchor | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return CANVAS_ANCHOR_ALIASES[key];
}

function stripPolitePrefix(text: string): string {
  return text
    .replace(/^(?:请|麻烦(?:你)?|帮我|给我|先|现在|立刻|马上|顺便|也)+/g, "")
    .trim();
}

function matchSingleClauseInternal(
  rawClause: string,
  options?: Pick<FastCommandMatchOptions, "activeCanvasIds">,
): FastDesktopCommand | undefined {
  const normalized = normalizeUtterance(rawClause);
  if (!normalized || normalized.length > 28) return undefined;
  if (NEGATION_RE.test(normalized)) return undefined;

  const text = stripPolitePrefix(normalized);
  if (!text) return undefined;

  // 1. Volume & Media Native Controls (checked before open_app so "打开声音" -> volume_unmute)
  if (/^(?:取消静音|打开声音|恢复声音)$/i.test(text)) {
    return {
      name: "mac_system",
      args: { action: "volume", mute: false },
      dedupGroup: "volume_unmute",
      dedupKey: "volume_unmute",
      label: "极速取消静音",
    };
  }
  if (/^(?:静音|关掉声音|关闭声音)$/i.test(text)) {
    return {
      name: "mac_system",
      args: { action: "volume", mute: true },
      dedupGroup: "volume_mute",
      dedupKey: "volume_mute",
      label: "极速静音",
    };
  }
  if (
    /^(?:把)?(?:音量|声音)(?:调大|加大|大一点|放大)$/i.test(text) ||
    /^(?:调大|加大)(?:音量|声音)$/i.test(text)
  ) {
    return {
      name: "mac_system",
      args: { action: "volume", delta: 15 },
      dedupGroup: "volume_up",
      dedupKey: "volume_up",
      label: "极速调大音量",
    };
  }
  if (
    /^(?:把)?(?:音量|声音)(?:调小|减小|小一点|放小)$/i.test(text) ||
    /^(?:调小|减小)(?:音量|声音)$/i.test(text)
  ) {
    return {
      name: "mac_system",
      args: { action: "volume", delta: -15 },
      dedupGroup: "volume_down",
      dedupKey: "volume_down",
      label: "极速调小音量",
    };
  }
  if (/^(?:暂停音乐|继续播放|播放音乐|暂停播放)$/i.test(text)) {
    return {
      name: "mac_system",
      args: { action: "media", cmd: "play_pause" },
      dedupGroup: "media_play_pause",
      dedupKey: "media_play_pause",
      label: "极速播放/暂停",
    };
  }
  if (/^(?:切歌|下一首|下一曲)$/i.test(text)) {
    return {
      name: "mac_system",
      args: { action: "media", cmd: "next" },
      dedupGroup: "media_next",
      dedupKey: "media_next",
      label: "极速下一首",
    };
  }
  if (/^(?:上一首|上一曲)$/i.test(text)) {
    return {
      name: "mac_system",
      args: { action: "media", cmd: "previous" },
      dedupGroup: "media_previous",
      dedupKey: "media_previous",
      label: "极速上一首",
    };
  }

  // 2. Enter / Exit Fullscreen
  if (/^(?:(?:把)?(?:这个|当前|它)?(?:窗口)?)?(?:退出|取消|关闭)全屏(?:幕)?$/i.test(text) || /^exit\s+full\s*screen$/i.test(text)) {
    return {
      name: "manage_window",
      args: { action: "exit_fullscreen" },
      dedupGroup: "exit_fullscreen",
      dedupKey: "exit_fullscreen",
      label: "极速退出全屏",
    };
  }
  if (
    /^(?:(?:把)?(?:这个|当前|它)?(?:窗口)?)?(?:进入|切换成?|变成|弄成|调成)?全屏(?:幕)?(?:显示)?$/i.test(text) ||
    /^(?:enter\s+)?full\s*screen$/i.test(text)
  ) {
    return {
      name: "manage_window",
      args: { action: "fullscreen" },
      dedupGroup: "fullscreen",
      dedupKey: "fullscreen",
      label: "极速全屏",
    };
  }
  const appFullscreenMatch = text.match(/^(?:把\s*)?(.+?)\s*(?:窗口)?(?:进入|切换成?|变成|弄成)?全屏(?:幕)?(?:显示)?$/i);
  if (appFullscreenMatch?.[1]) {
    const app = resolveKnownFastApp(appFullscreenMatch[1]);
    if (app) {
      return {
        name: "manage_window",
        args: { action: "fullscreen", app },
        dedupGroup: "fullscreen",
        dedupKey: `fullscreen:${app.toLowerCase()}`,
        dedupTarget: app.toLowerCase(),
        label: `极速全屏 ${app}`,
      };
    }
  }

  // 3. Window Tiling (left / right / max / minimize)
  const tileLeftBare = /^(?:(?:把\s*)?(?:这个|当前|它)?(?:窗口)?\s*)?(?:铺满左半[边屏]|放到左半[边屏]|移到左半[边屏]|左半[边屏]|靠左(?:边|侧)?|左分屏|窗口(?:放|移)到?左[边侧]|tile\s+left|snap\s+left)$/i;
  const tileLeftApp = /^(?:把\s*)?(.+?)\s*(?:窗口)?(?:铺满左半[边屏]|放到左半[边屏]|移到左半[边屏]|左半[边屏]|靠左(?:边|侧)?|左分屏)$/i;
  if (tileLeftBare.test(text)) {
    return {
      name: "manage_window",
      args: { action: "left" },
      dedupGroup: "window_left",
      dedupKey: "window_left",
      label: "极速左半屏",
    };
  }
  const tileLeftAppMatch = text.match(tileLeftApp);
  if (tileLeftAppMatch?.[1]) {
    const app = resolveKnownFastApp(tileLeftAppMatch[1]);
    if (app) {
      return {
        name: "manage_window",
        args: { action: "left", app },
        dedupGroup: "window_left",
        dedupKey: `window_left:${app.toLowerCase()}`,
        dedupTarget: app.toLowerCase(),
        label: `极速左半屏 ${app}`,
      };
    }
  }
  const tileRightBare = /^(?:(?:把\s*)?(?:这个|当前|它)?(?:窗口)?\s*)?(?:铺满右半[边屏]|放到右半[边屏]|移到右半[边屏]|右半[边屏]|靠右(?:边|侧)?|右分屏|窗口(?:放|移)到?右[边侧]|tile\s+right|snap\s+right)$/i;
  const tileRightApp = /^(?:把\s*)?(.+?)\s*(?:窗口)?(?:铺满右半[边屏]|放到右半[边屏]|移到右半[边屏]|右半[边屏]|靠右(?:边|侧)?|右分屏)$/i;
  if (tileRightBare.test(text)) {
    return {
      name: "manage_window",
      args: { action: "right" },
      dedupGroup: "window_right",
      dedupKey: "window_right",
      label: "极速右半屏",
    };
  }
  const tileRightAppMatch = text.match(tileRightApp);
  if (tileRightAppMatch?.[1]) {
    const app = resolveKnownFastApp(tileRightAppMatch[1]);
    if (app) {
      return {
        name: "manage_window",
        args: { action: "right", app },
        dedupGroup: "window_right",
        dedupKey: `window_right:${app.toLowerCase()}`,
        dedupTarget: app.toLowerCase(),
        label: `极速右半屏 ${app}`,
      };
    }
  }
  const maxBare = /^(?:(?:把\s*)?(?:这个|当前|它)?(?:窗口)?\s*)?(?:窗口)?最大化$/i;
  const maxApp = /^(?:把\s*)?(.+?)\s*(?:窗口)?最大化$/i;
  if (maxBare.test(text) || /^maximize(?:\s+window)?$/i.test(text)) {
    return {
      name: "manage_window",
      args: { action: "max" },
      dedupGroup: "window_max",
      dedupKey: "window_max",
      label: "极速最大化",
    };
  }
  const maxAppMatch = text.match(maxApp);
  if (maxAppMatch?.[1]) {
    const app = resolveKnownFastApp(maxAppMatch[1]);
    if (app) {
      return {
        name: "manage_window",
        args: { action: "max", app },
        dedupGroup: "window_max",
        dedupKey: `window_max:${app.toLowerCase()}`,
        dedupTarget: app.toLowerCase(),
        label: `极速最大化 ${app}`,
      };
    }
  }
  const minBare = /^(?:(?:把\s*)?(?:这个|当前|它)?(?:窗口)?\s*)?(?:窗口)?最小化$/i;
  const minApp = text.match(/^(?:把\s*)?(.+?)\s*(?:窗口)?最小化$/i) ?? text.match(/^最小化\s*(.+?)$/i);
  if (minBare.test(text) || /^minimize(?:\s+window)?$/i.test(text)) {
    return {
      name: "manage_window",
      args: { action: "minimize" },
      dedupGroup: "window_minimize",
      dedupKey: "window_minimize",
      label: "极速最小化",
    };
  }
  if (minApp?.[1]) {
    const rawTarget = minApp[1].trim();
    if (/^(?:这个|当前|它)?(?:窗口)?$|^它$/i.test(rawTarget)) {
      return {
        name: "manage_window",
        args: { action: "minimize" },
        dedupGroup: "window_minimize",
        dedupKey: "window_minimize",
        label: "极速最小化",
      };
    }
    const app = resolveKnownFastApp(rawTarget);
    if (app) {
      return {
        name: "manage_window",
        args: { action: "minimize", app },
        dedupGroup: "window_minimize",
        dedupKey: `window_minimize:${app.toLowerCase()}`,
        dedupTarget: app.toLowerCase(),
        label: `极速最小化 ${app}`,
      };
    }
  }

  // 4. Open Known App (skip when user specifies a browser profile/account qualifier)
  const openAppMatch =
    !PROFILE_QUALIFIER_RE.test(normalized)
      ? (text.match(/^(?:打开|切到|切换到|切换|启动|唤起|调出)(?:一下)?\s*(.+?)$/i) ??
          text.match(/^把\s*(.+?)\s*(?:打开|切出来|唤起|启动)$/i) ??
          text.match(/^(?:open|switch\s+to|launch)\s+(.+?)$/i))
      : null;
  if (openAppMatch?.[1]) {
    const app = resolveKnownFastApp(openAppMatch[1]);
    if (app) {
      return {
        name: "open_app",
        args: { name: app, moveToCurrentDisplay: true },
        dedupGroup: "open_app",
        dedupKey: `open_app:${app.toLowerCase()}`,
        dedupTarget: app.toLowerCase(),
        label: `极速打开 ${app}`,
      };
    }
  }

  // 5. Close Known App (requires explicit known app name — never bare "关闭"/"关掉")
  const closeAppMatch =
    text.match(/^(?:关闭|关掉|退掉|退出)(?:一下)?\s*(.+?)$/i) ??
    text.match(/^把\s*(.+?)\s*(?:关闭|关掉|退掉|退出)$/i) ??
    text.match(/^close\s+(.+?)$/i);
  if (closeAppMatch?.[1]) {
    const app = resolveKnownFastApp(closeAppMatch[1]);
    if (app) {
      return {
        name: "manage_window",
        args: { action: "close", app },
        dedupGroup: "window_close",
        dedupKey: `window_close:${app.toLowerCase()}`,
        dedupTarget: app.toLowerCase(),
        label: `极速关闭 ${app}`,
      };
    }
  }

  // 6. Scroll Down / Up
  if (/^(?:往|向)下(?:滑|滚|翻|拉)(?:动|一点|一下|一页)?$/i.test(text) || /^scroll\s+down$/i.test(text)) {
    return {
      name: "scroll",
      args: { x: 0.5, y: 0.5, dy: -6 },
      dedupGroup: "scroll_down",
      dedupKey: "scroll_down",
      label: "极速下滑",
    };
  }
  if (/^(?:往|向)上(?:滑|滚|翻|拉)(?:动|一点|一下|一页)?$/i.test(text) || /^scroll\s+up$/i.test(text)) {
    return {
      name: "scroll",
      args: { x: 0.5, y: 0.5, dy: 6 },
      dedupGroup: "scroll_up",
      dedupKey: "scroll_up",
      label: "极速上滑",
    };
  }

  // 7. Clear Desktop Canvas
  if (
    /^(?:清空|清除|清掉|去掉|删掉|移除)(?:所有|全部|刚才画的|桌面上?的)?(?:桌面)?(?:画布|标注|涂鸦|贴纸|插画|图形|西高地|画的(?:东西|画)?)$/i.test(text) ||
    /^把(?:所有|全部|刚才画的|桌面上?的)?(?:桌面)?(?:画布|标注|涂鸦|贴纸|西高地|画的(?:东西|画)?)(?:清空|清除|清掉|去掉|删掉|移除)$/i.test(text) ||
    /^clear\s+canvas$/i.test(text)
  ) {
    return {
      name: "desktop_canvas",
      args: { action: "clear" },
      dedupGroup: "canvas_clear",
      dedupKey: "canvas_clear",
      label: "极速清空画布",
    };
  }

  // 8. Canvas Anchor Move (ONLY when exactly 1 canvas object is active)
  if (options?.activeCanvasIds?.length === 1) {
    const objId = options.activeCanvasIds[0]!;
    const canvasMoveMatch = text.match(
      /^(?:把(?:它|这个|那个|画布|图形|贴纸|卡片|西高地|小狗|猫|画)?\s*)?(?:放|移|移动|挪|挪动|摆|放回|移回)(?:到|至|在|去)?(?:屏幕)?(右上角|右上|右上方|右下角|右下|右下方|左上角|左上|左上方|左下角|左下|左下方|正上方|顶部|最上面|上方|正下方|底部|最下面|下方|最?左边|左侧|左面|最?右边|右侧|右面|屏幕中间|正中间|正中|中间|居中)$/i,
    );
    if (canvasMoveMatch?.[1]) {
      const anchor = resolveFastCanvasAnchor(canvasMoveMatch[1]);
      if (anchor) {
        return {
          name: "desktop_canvas",
          args: { action: "move", id: objId, anchor },
          dedupGroup: "canvas_move",
          dedupKey: `canvas_move:${anchor}`,
          dedupTarget: anchor,
          label: `极速移至 ${anchor}`,
        };
      }
    }
  }

  // 9. Font / Page Zoom In / Out
  const zoomInMatch =
    text.match(/^(?:把)?(?:字体|字号|画面|页面)(?:调大|放大|加大|变大)(?:([一二两三四五六七八1-8])(?:次|下|档|级))?$/i) ??
    text.match(/^(?:调大|放大|加大)(?:字体|字号)(?:([一二两三四五六七八1-8])(?:次|下|档|级))?$/i);
  if (zoomInMatch) {
    const repeat = parseRepeatCount(zoomInMatch[1], 2);
    return {
      name: "press_key",
      args: { key: "=", mods: ["meta"], repeat },
      dedupGroup: "zoom_in",
      dedupKey: "zoom_in",
      label: `极速放大字号 ×${repeat}`,
    };
  }
  const zoomOutMatch =
    text.match(/^(?:把)?(?:字体|字号|画面|页面)(?:调小|缩小|减小|变小)(?:([一二两三四五六七八1-8])(?:次|下|档|级))?$/i) ??
    text.match(/^(?:调小|缩小|减小)(?:字体|字号)(?:([一二两三四五六七八1-8])(?:次|下|档|级))?$/i);
  if (zoomOutMatch) {
    const repeat = parseRepeatCount(zoomOutMatch[1], 2);
    return {
      name: "press_key",
      args: { key: "-", mods: ["meta"], repeat },
      dedupGroup: "zoom_out",
      dedupKey: "zoom_out",
      label: `极速缩小字号 ×${repeat}`,
    };
  }

  return undefined;
}

/**
 * Splits a streaming partial utterance into completed lead clauses (terminated by punctuation,
 * conjunctions like `然后`/`再`/`并且`/`接着`/`并`, or zero-comma verb-transition boundaries after
 * a completed `"打开/启动/切到 <KnownApp>"` lead) and the still-in-progress trailing fragment.
 */
function splitStreamingClauses(
  rawText: string,
  hasTrailingWhitespace = false,
): { completed: string[]; trailing: string } {
  const completed: string[] = [];
  let cursor = 0;
  CLAUSE_BOUNDARY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLAUSE_BOUNDARY_RE.exec(rawText)) !== null) {
    const segment = rawText.slice(cursor, match.index).replace(CONJUNCTION_LEADING_RE, "").trim();
    if (segment) {
      const leadSplit = trySplitLeadOpenAppClause(segment, false);
      if (leadSplit) {
        completed.push(leadSplit.lead);
        if (leadSplit.rest) completed.push(leadSplit.rest);
      } else {
        completed.push(segment);
      }
    }
    cursor = match.index + match[0].length;
  }
  let trailing = rawText.slice(cursor).replace(CONJUNCTION_LEADING_RE, "").trim();
  if (trailing) {
    const leadSplit = trySplitLeadOpenAppClause(trailing, hasTrailingWhitespace);
    if (leadSplit) {
      completed.push(leadSplit.lead);
      trailing = leadSplit.rest;
    }
  }
  return { completed, trailing };
}

/**
 * Freefall-inspired L-1 deterministic fast-command channel (`<20ms`, zero cloud LLM wait).
 * Strictly anchored to single-clause unambiguous commands so multi-step utterances
 * (e.g. "打开终端然后全屏" or "不要全屏") are NOT matched as a single command (multi-clause
 * streaming uses `extractMidSpeechFastCommands`).
 */
export function matchFastDesktopCommand(
  rawText: string,
  options?: Pick<FastCommandMatchOptions, "activeCanvasIds">,
): FastDesktopCommand | undefined {
  const text = normalizeUtterance(rawText);
  if (!text || text.length > 28) return undefined;
  // Reject multi-clause utterances here; callers that want clause-by-clause execution use
  // `extractMidSpeechFastCommands`.
  const { completed, trailing } = splitStreamingClauses(text, false);
  if (completed.length > 0 && trailing.length > 0) return undefined;
  if (completed.length > 1) return undefined;
  return matchSingleClauseInternal(text, options);
}

/**
 * True "边说边做" (speak-while-acting) streaming mid-speech clause speculator.
 * Evaluates completed lead clauses (terminated by punctuation, conjunctions `然后`/`再`/`并且`/`接着`/`并`,
 * or zero-comma verb-transition clauses after `"打开/启动/切到 <KnownApp>"`) while the user is STILL
 * speaking, stopping at the first non-filler unmatched/negated clause so we never execute step 2
 * ahead of an unexecuted cloud step 1.
 * Pass `options.includeTrailing = true` on final transcript / steer / speechEnd to also evaluate the last clause.
 */
export function extractMidSpeechFastCommands(
  partialText: string,
  matchedKeys: Set<string>,
  options?: FastCommandMatchOptions,
): FastDesktopCommand[] {
  const hasTrailingWhitespace = /\s$/.test(partialText);
  const raw = partialText.trim();
  if (!raw) return [];

  const { completed, trailing } = splitStreamingClauses(raw, hasTrailingWhitespace);
  const candidates = options?.includeTrailing && trailing ? [...completed, trailing] : completed;
  if (candidates.length === 0) return [];

  const out: FastDesktopCommand[] = [];
  for (const clause of candidates) {
    const cleaned = normalizeUtterance(clause);
    if (!cleaned) continue;
    if (FILLER_CLAUSE_RE.test(cleaned)) continue;
    if (NEGATION_RE.test(cleaned)) break;

    const cmd = matchSingleClauseInternal(cleaned, options);
    if (!cmd) {
      // Stop speculative chain on any non-filler unmatched clause to preserve causal ordering.
      break;
    }
    if (matchedKeys.has(cmd.dedupKey)) continue;
    matchedKeys.add(cmd.dedupKey);
    out.push(cmd);
  }
  return out;
}

function appMatchesTarget(callAppRaw: unknown, dedupTarget?: string): boolean {
  if (!dedupTarget) return true;
  if (typeof callAppRaw !== "string" || !callAppRaw.trim()) return false;
  const resolved = resolveKnownFastApp(callAppRaw);
  if (resolved) return resolved.toLowerCase() === dedupTarget.toLowerCase();
  return callAppRaw.trim().toLowerCase() === dedupTarget.toLowerCase();
}

function optionalAppMatchesTarget(callAppRaw: unknown, dedupTarget?: string): boolean {
  if (!dedupTarget) return true;
  if (typeof callAppRaw !== "string" || !callAppRaw.trim()) return true;
  return appMatchesTarget(callAppRaw, dedupTarget);
}

/**
 * Detects whether a cloud model's tool call duplicates an L-1 fast command already executed
 * locally in the same turn, preventing accidental double-toggle (e.g. toggling fullscreen back off),
 * double-open, or double-scroll/double-zoom.
 */
export function matchesFastCommandDedup(
  call: BrainToolCall,
  group: FastCommandDedupGroup,
  dedupTarget?: string,
): boolean {
  const name = call.name.replace(/^(?:thinker|default_api|functions|tools)[:.]/i, "").trim().toLowerCase();
  const args = call.args ?? {};
  const action = String(args.action ?? "").trim().toLowerCase();
  const query = String(args.query ?? "").trim().toLowerCase();
  const key = String(args.key ?? "").trim().toLowerCase();
  const modsRaw = Array.isArray(args.mods) ? args.mods : Array.isArray(args.modifiers) ? args.modifiers : [];
  const mods = modsRaw.map((m) => String(m).toLowerCase());
  const hasMeta = mods.some((m) => m === "meta" || m === "cmd" || m === "command");
  const hasCtrl = mods.some((m) => m === "ctrl" || m === "control");

  switch (group) {
    case "open_app":
      return (
        (name === "open_app" && appMatchesTarget(args.name ?? args.app, dedupTarget)) ||
        ((name === "window" || name === "manage_window") &&
          action === "open" &&
          appMatchesTarget(args.app ?? args.name, dedupTarget))
      );
    case "fullscreen":
      return (
        ((name === "manage_window" || name === "window") &&
          action === "fullscreen" &&
          optionalAppMatchesTarget(args.app, dedupTarget)) ||
        (name === "app_menu" &&
          action === "trigger" &&
          /(?:全屏|full\s*screen)/i.test(query) &&
          !/(?:退出|exit)/i.test(query)) ||
        (name === "press_key" && key === "f" && hasMeta && hasCtrl)
      );
    case "exit_fullscreen":
      return (
        ((name === "manage_window" || name === "window") && action === "exit_fullscreen") ||
        (name === "app_menu" && action === "trigger" && /(?:退出全屏|exit\s*full\s*screen|全屏)/i.test(query)) ||
        (name === "press_key" && ((key === "f" && hasMeta && hasCtrl) || key === "escape" || key === "esc"))
      );
    case "window_left":
      return (
        (name === "manage_window" || name === "window") &&
        action === "left" &&
        optionalAppMatchesTarget(args.app, dedupTarget)
      );
    case "window_right":
      return (
        (name === "manage_window" || name === "window") &&
        action === "right" &&
        optionalAppMatchesTarget(args.app, dedupTarget)
      );
    case "window_max":
      return (
        (name === "manage_window" || name === "window") &&
        action === "max" &&
        optionalAppMatchesTarget(args.app, dedupTarget)
      );
    case "window_minimize":
      return (
        (name === "manage_window" || name === "window") &&
        action === "minimize" &&
        optionalAppMatchesTarget(args.app, dedupTarget)
      );
    case "window_close":
      return (
        (name === "manage_window" || name === "window") &&
        action === "close" &&
        optionalAppMatchesTarget(args.app, dedupTarget)
      );
    case "scroll_down":
      return (
        (name === "scroll" && Number(args.dy) < 0) ||
        (name === "pointer_action" && String(args.kind ?? "").toLowerCase() === "scroll" && Number(args.dy) < 0)
      );
    case "scroll_up":
      return (
        (name === "scroll" && Number(args.dy) > 0) ||
        (name === "pointer_action" && String(args.kind ?? "").toLowerCase() === "scroll" && Number(args.dy) > 0)
      );
    case "canvas_clear":
      return (
        name === "clear_annotations" ||
        ((name === "desktop_canvas" || name === "canvas") && action === "clear")
      );
    case "canvas_move": {
      if ((name !== "desktop_canvas" && name !== "canvas") || action !== "move") return false;
      const callAnchor = resolveFastCanvasAnchor(args.anchor ?? args.position);
      if (dedupTarget && callAnchor) {
        return callAnchor === dedupTarget;
      }
      return true;
    }
    case "zoom_in":
      return (
        (name === "press_key" && hasMeta && ["=", "+", "plus", "equal", "kp_add"].includes(key)) ||
        (name === "app_menu" && action === "trigger" && /(?:放大|bigger|zoom\s*in|larger)/i.test(query))
      );
    case "zoom_out":
      return (
        (name === "press_key" && hasMeta && ["-", "minus", "kp_subtract"].includes(key)) ||
        (name === "app_menu" && action === "trigger" && /(?:缩小|smaller|zoom\s*out)/i.test(query))
      );
    case "volume_mute":
      return (name === "mac_system" || name === "system") && action === "volume" && args.mute === true;
    case "volume_unmute":
      return (name === "mac_system" || name === "system") && action === "volume" && args.mute === false;
    case "volume_up":
      return (name === "mac_system" || name === "system") && action === "volume" && Number(args.delta) > 0;
    case "volume_down":
      return (name === "mac_system" || name === "system") && action === "volume" && Number(args.delta) < 0;
    case "media_play_pause":
      return (name === "mac_system" || name === "system") && action === "media" && String(args.cmd ?? "") === "play_pause";
    case "media_next":
      return (name === "mac_system" || name === "system") && action === "media" && String(args.cmd ?? "") === "next";
    case "media_previous":
      return (name === "mac_system" || name === "system") && action === "media" && String(args.cmd ?? "") === "previous";
  }
}
