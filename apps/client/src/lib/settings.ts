import {
  parseScreenRouteHints,
  recordScreenRouteHint,
  type ScreenRouteHint,
} from "@linkshell/client-core";
import Storage from "@/lib/storage";

/** The development default: a host started with `linkshell host --dev-port 7878` on this Mac. */
export const DEFAULT_HOST_URL = process.env.EXPO_PUBLIC_LINKSHELL_HOST ?? "ws://127.0.0.1:7878";

function read(key: string): string | null {
  try {
    return Storage.getItemSync(key);
  } catch {
    return null;
  }
}

/** Accepts "192.168.1.5:7878", "ws://…" or "wss://…" and returns a WebSocket URL, or null. */
export function normalizeHostUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withScheme = /^wss?:\/\//i.test(trimmed) ? trimmed : `ws://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (!url.hostname) return null;
    return withScheme.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

const SCREEN_MODE_KEY = "screen.mode";

/** How the screen viewer treats touches: watching only, or moving the computer's pointer. */
export type ScreenMode = "view" | "trackpad" | "touch";

/** The mode last chosen in the screen viewer; watching only until one is. */
export function loadScreenMode(): ScreenMode {
  const stored = read(SCREEN_MODE_KEY);
  return stored === "trackpad" || stored === "touch" ? stored : "view";
}

export function saveScreenMode(mode: ScreenMode): void {
  try {
    Storage.setItemSync(SCREEN_MODE_KEY, mode);
  } catch {
    // As above: the viewer starts watching only.
  }
}

const SCREEN_WIDTH_KEY = "screen.width";

/** How wide the screen's video may be, in pixels; "native" is the display's own width. 1920 unless chosen. */
export type ScreenWidth = "1280" | "1920" | "2560" | "native";
const SCREEN_WIDTHS: readonly ScreenWidth[] = ["1280", "1920", "2560", "native"];

export function isScreenWidth(value: unknown): value is ScreenWidth {
  return SCREEN_WIDTHS.includes(value as ScreenWidth);
}

export function loadScreenWidth(): ScreenWidth {
  const stored = read(SCREEN_WIDTH_KEY);
  return isScreenWidth(stored) ? stored : "1920";
}

export function saveScreenWidth(width: ScreenWidth): void {
  try {
    Storage.setItemSync(SCREEN_WIDTH_KEY, width);
  } catch {
    // The viewer then starts at 1920.
  }
}

const SCREEN_PACING_KEY = "screen.pacing";

/**
 * How the screen's video is paced on the phone: "immediate" shows each frame the moment it is decoded
 * (most responsive, the default); "smooth" keeps WebRTC's jitter buffer, about +50 ms on Wi-Fi, for watching.
 */
export type ScreenPacing = "immediate" | "smooth";

export function isScreenPacing(value: unknown): value is ScreenPacing {
  return value === "immediate" || value === "smooth";
}

export function loadScreenPacing(): ScreenPacing {
  return read(SCREEN_PACING_KEY) === "smooth" ? "smooth" : "immediate";
}

export function saveScreenPacing(pacing: ScreenPacing): void {
  try {
    Storage.setItemSync(SCREEN_PACING_KEY, pacing);
  } catch {
    // The viewer then starts with the lowest latency.
  }
}

const SCREEN_SHORTCUTS_KEY = "screen.shortcuts";
const SHORTCUT_MODIFIERS = ["ctrl", "alt", "shift", "cmd"] as const;
// The keys the computer knows by name (apps/mac, Keys.swift).
const SHORTCUT_KEY = /^(?:[a-z0-9\-=[\]\\;',./`]|return|tab|space|backspace|escape|left|right|down|up|delete|home|end|pageup|pagedown|f(?:[1-9]|1[0-2]))$/;

/** A key combination the user added to the screen viewer's shortcuts: a name, a key, its modifiers. */
interface ScreenShortcut {
  name: string;
  k: string;
  m: (typeof SHORTCUT_MODIFIERS)[number][];
}

/** What the viewer page sent, or what was kept: only the shortcuts the computer would take, 24 at most. */
export function screenShortcuts(value: unknown): ScreenShortcut[] {
  const kept: ScreenShortcut[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    if (kept.length === 24) break;
    if (!entry || typeof entry !== "object") continue;
    const { name, k, m } = entry as { name?: unknown; k?: unknown; m?: unknown };
    if (typeof k !== "string" || !SHORTCUT_KEY.test(k) || typeof name !== "string" || !name.trim()) continue;
    kept.push({ name: [...name.trim()].slice(0, 16).join(""), k, m: SHORTCUT_MODIFIERS.filter((modifier) => Array.isArray(m) && m.includes(modifier)) });
  }
  return kept;
}

/**
 * The user's own shortcuts in the screen viewer. Kept here and handed to the page, because the page has
 * nowhere to keep them: its address (a port on loopback) is another one every time.
 */
export function loadScreenShortcuts(): ScreenShortcut[] {
  try {
    return screenShortcuts(JSON.parse(read(SCREEN_SHORTCUTS_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export function saveScreenShortcuts(shortcuts: ScreenShortcut[]): void {
  try {
    Storage.setItemSync(SCREEN_SHORTCUTS_KEY, JSON.stringify(shortcuts));
  } catch {
    // As above: the viewer then has only the shortcuts it comes with.
  }
}

const SCREEN_AUDIO_KEY = "screen.audio";

export function loadScreenAudio(): boolean {
  return read(SCREEN_AUDIO_KEY) === "1";
}

export function saveScreenAudio(enabled: boolean): void {
  try {
    Storage.setItemSync(SCREEN_AUDIO_KEY, enabled ? "1" : "0");
  } catch {
    // Default back to muted if storage write fails.
  }
}

const SCREEN_MIC_AUTO_SWITCH_KEY = "screen.mic.autoSwitch";

export function loadScreenMicAutoSwitch(): boolean {
  return read(SCREEN_MIC_AUTO_SWITCH_KEY) !== "0";
}

export function saveScreenMicAutoSwitch(enabled: boolean): void {
  try {
    Storage.setItemSync(SCREEN_MIC_AUTO_SWITCH_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage write failure.
  }
}

const SCREEN_MATCH_KEY = "screen.match";

/**
 * Whether a tablet / large-screen device asks the remote Mac or Windows host to match its screen
 * aspect ratio and DPI (`match=WxH@scale`), eliminating letterbox black bars. Defaults to enabled
 * (matching desktop-ui); phones are unaffected because `mobileScreenMatch` returns undefined there.
 */
export function loadScreenMatch(): boolean {
  return read(SCREEN_MATCH_KEY) !== "0";
}

export function saveScreenMatch(enabled: boolean): void {
  try {
    Storage.setItemSync(SCREEN_MATCH_KEY, enabled ? "1" : "0");
  } catch {
    // Default back to matched resolution if storage write fails.
  }
}

const SCREEN_ROUTE_HINTS_KEY = "screen.routeHints";

export function loadScreenRouteHint(computerKey: string): ScreenRouteHint | undefined {
  if (!computerKey) return undefined;
  return parseScreenRouteHints(read(SCREEN_ROUTE_HINTS_KEY))[computerKey];
}

export function saveScreenRouteHint(computerKey: string, hint: ScreenRouteHint): void {
  if (!computerKey) return;
  try {
    const current = parseScreenRouteHints(read(SCREEN_ROUTE_HINTS_KEY));
    const next = recordScreenRouteHint(current, computerKey, hint);
    if (next === current) return;
    Storage.setItemSync(SCREEN_ROUTE_HINTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage write failure.
  }
}
