import { currentLocale, pickLocaleText, type Locale } from "@/lib/locale-text";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const pad = (n: number) => String(n).padStart(2, "0");

const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS: Record<Locale, readonly string[]> = {
  zh: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  ja: ["日曜", "月曜", "火曜", "水曜", "木曜", "金曜", "土曜"],
};

/** "刚刚", "5 分钟前", "14:20", "昨天", "周三", "9月3日", "2025年9月3日" (in the app's language). */
export function relativeTime(ts: number, now = Date.now()): string {
  const locale = currentLocale();
  const diff = now - ts;
  if (diff < MINUTE) return pickLocaleText(locale, { zh: "刚刚", en: "Just now", ja: "たった今" });
  if (diff < HOUR) {
    const minutes = Math.floor(diff / MINUTE);
    return pickLocaleText(locale, { zh: `${minutes} 分钟前`, en: `${minutes} min ago`, ja: `${minutes} 分前` });
  }
  const date = new Date(ts);
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (ts >= startOfToday) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (ts >= startOfToday - DAY) return pickLocaleText(locale, { zh: "昨天", en: "Yesterday", ja: "昨日" });
  if (ts >= startOfToday - 6 * DAY) return WEEKDAYS[locale][date.getDay()]!;
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (date.getFullYear() === today.getFullYear()) {
    return pickLocaleText(locale, { zh: `${month}月${day}日`, en: `${EN_MONTHS[date.getMonth()]} ${day}`, ja: `${month}月${day}日` });
  }
  const year = date.getFullYear();
  return pickLocaleText(locale, { zh: `${year}年${month}月${day}日`, en: `${EN_MONTHS[date.getMonth()]} ${day}, ${year}`, ja: `${year}年${month}月${day}日` });
}

/** "14:20" or "昨天 14:20" — for timeline separators. */
export function clockTime(ts: number, now = Date.now()): string {
  const date = new Date(ts);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  // Within the hour relativeTime says "just now" / "N min ago"; a separator wants the clock time.
  if (now - ts < HOUR) return time;
  const day = relativeTime(ts, now);
  return day.includes(":") ? time : `${day} ${time}`;
}

export function duration(ms: number): string {
  const locale = currentLocale();
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return pickLocaleText(locale, { zh: `${seconds} 秒`, en: `${seconds}s`, ja: `${seconds} 秒` });
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest
      ? pickLocaleText(locale, { zh: `${hours} 小时 ${rest} 分`, en: `${hours}h ${rest}m`, ja: `${hours} 時間 ${rest} 分` })
      : pickLocaleText(locale, { zh: `${hours} 小时`, en: `${hours}h`, ja: `${hours} 時間` });
  }
  const rest = seconds % 60;
  return rest
    ? pickLocaleText(locale, { zh: `${minutes} 分 ${rest} 秒`, en: `${minutes}m ${rest}s`, ja: `${minutes} 分 ${rest} 秒` })
    : pickLocaleText(locale, { zh: `${minutes} 分钟`, en: `${minutes} min`, ja: `${minutes} 分` });
}

export function compactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

/** "812 B", "3.4 KB", "1.2 MB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** Last path segment, for project names. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Replaces the home directory prefix with "~". */
let hostHome: string | undefined;

/** The connected computer's home directory (from its machine info). */
export function setHostHome(home: string | undefined): void {
  hostHome = home && home !== "/" ? home.replace(/[\\/]+$/, "") : undefined;
}

/** A path on the computer, with its home directory as `~`. */
export function shortPath(path: string): string {
  if (hostHome && (path === hostHome || path.startsWith(`${hostHome}/`) || path.startsWith(`${hostHome}\\`))) {
    return `~${path.slice(hostHome.length)}`;
  }
  return path.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}
