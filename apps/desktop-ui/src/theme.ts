import brandColors from "../../client/src/theme/brand-colors.json";
import { desktopPlatform } from "./bridge/desktop-bridge";

type ColorPair = readonly [light: string, dark: string];
type Palette = Record<string, ColorPair>;
export type ThemeMode = "light" | "dark" | "system";
type ResolvedTheme = "light" | "dark";

const pair = (values: readonly string[]): ColorPair => [values[0]!, values[1]!];

/**
 * Brand and status hues come exclusively from `apps/client/src/theme/brand-colors.json`
 * (`docs/design/visual-system.md`). Semantic aliases point to those canonical pairs so
 * desktop, mobile, watch, and site never drift.
 */
const brandAliases: Palette = {
  link: pair(brandColors.accent),
  focus: pair(brandColors.accent),
  info: pair(brandColors.running),
  runningSoft: pair(brandColors.accentSoft),
  success: pair(brandColors.ok),
  warning: pair(brandColors.waiting),
  primaryForeground: ["#ffffff", "#ffffff"],
  monitorCpu: pair(brandColors.accent),
};

/**
 * 7-tier Warm Neutral & Terracotta Clay multi-elevation surface and typography ramp
 * for LinkShell Desktop (macOS & Windows).
 * Every light and dark surface satisfies WCAG AA >= 4.5:1 for both `secondaryLabel` and
 * `tertiaryLabel`, with `contrast(secondaryLabel) > contrast(tertiaryLabel) + 1.0`.
 */
const desktopNeutrals: Palette = {
  // L0 Grounded Warm Stone / Deep Obsidian Shell & L1 Sidebar Rail (macOS vibrancy uses translucent L1 in CSS)
  ground: ["#ebe9e2", "#10100f"],
  sidebar: ["#ebe9e2", "#10100f"],
  sidebarTranslucent: ["rgba(235,233,226,0.78)", "rgba(16,16,15,0.78)"],
  sidebarAccent: ["rgba(23,22,21,0.06)", "rgba(243,241,235,0.075)"],

  // L2 Sculpted Floating Workspace Island Canvas (100% opaque to protect text contrast & GPU compositing)
  plain: ["#fcfbf8", "#1a1a18"],

  // L3 Inspector / Split Workbench / Grouped Management Canvas
  background: ["#f4f3ee", "#161614"],
  sheet: ["#f5f4ef", "#1d1d1b"],

  // L4 Recessed Instrument Well (Code blocks, Diffs, Logs, Segmented control tracks)
  inset: ["#e6e4dd", "#131311"],
  code: ["#efeee9", "#151513"],

  // L5 Elevated Tactile Surface Cards (Composer shell, Approval card, Fleet cards)
  card: ["#ffffff", "#22211f"],
  cardRaised: ["#faf9f6", "#292825"],
  composerSurface: ["#ffffff", "#232220"],
  composerToolbar: ["#faf9f6", "#1f1e1c"],
  userBubble: ["#f1efe8", "#262522"],

  // L6 Floating Top-Layer Surfaces (Menus, Popovers, Command Center, Modals, Tooltips)
  sheetCard: ["#ffffff", "#262522"],
  popover: ["#ffffff", "#262522"],

  // Monochrome High-Contrast Primary Keycaps
  primaryKeycapBg: ["#171615", "#f0eee8"],
  primaryKeycapFg: ["#fcfbf8", "#141413"],
  primaryKeycapHover: ["#2a2826", "#ffffff"],

  // Machined Control Surfaces (Header pills, Switchers, Segmented thumbs)
  controlBg: ["#ffffff", "#242321"],
  controlHover: ["#f7f6f2", "#2b2a27"],

  // Dedicated Warm Terminal Well (Light & Dark calibrated)
  terminal: ["#faf9f6", "#161614"],
  terminalBg: ["#faf9f6", "#161614"],
  terminalFg: ["#1a1918", "#ebe8e1"],
  terminalChrome: ["#f3f2ee", "#1b1b19"],

  // Ink Hierarchy (AA verified >= 4.5:1 across L0–L6 in both Light and Dark)
  label: ["#171615", "#f3f1eb"],
  secondaryLabel: ["#464440", "#c2bfb6"],
  tertiaryLabel: ["#605d57", "#9b988f"],
  // Decorative / disabled-only slot hint; never used for required UI copy
  quaternaryLabel: ["#8c8880", "#6b6861"],
  placeholder: ["#605d57", "#9b988f"],
  codeText: ["#1f1e1c", "#ebe8e1"],

  // Hairlines & Interactive Fills (real borders so Forced Colors preserves structure)
  borderSubtle: ["rgba(23,22,21,0.065)", "rgba(243,241,235,0.065)"],
  separator: ["rgba(23,22,21,0.105)", "rgba(243,241,235,0.10)"],
  separatorStrong: ["rgba(23,22,21,0.17)", "rgba(243,241,235,0.16)"],
  hover: ["rgba(23,22,21,0.05)", "rgba(243,241,235,0.06)"],
  active: ["rgba(23,22,21,0.085)", "rgba(243,241,235,0.095)"],
  fill: ["rgba(23,22,21,0.055)", "rgba(243,241,235,0.07)"],
  fillStrong: ["rgba(23,22,21,0.105)", "rgba(243,241,235,0.125)"],

  // Scrollbar Thumbs (>= 3:1 resting contrast against all surfaces)
  scrollbarThumb: ["#78756f", "#7e7b74"],
  scrollbarThumbHover: ["#595651", "#9b988f"],
};

/** Warm Shiki CSS-variable syntax theme tokens tuned for `#f1f0eb` / `#171715` code wells. */
const codeSyntaxColors: Palette = {
  "code-foreground": ["currentColor", "currentColor"],
  "code-background": ["transparent", "transparent"],
  "code-token-keyword": ["#9d345c", "#ec96b8"],
  "code-token-string": ["#1d6e42", "#79cfa0"],
  "code-token-string-expression": ["#1d6e42", "#79cfa0"],
  "code-token-function": ["#28558a", "#7fb0e0"],
  "code-token-constant": ["#a44522", "#eb9d72"],
  "code-token-parameter": ["#6f4296", "#c7a4e8"],
  "code-token-comment": ["#64615b", "#98958c"],
  "code-token-punctuation": ["currentColor", "currentColor"],
  "code-token-link": ["#28558a", "#7fb0e0"],
  "code-token-inserted": ["#176b3f", "#73d6a4"],
  "code-token-deleted": ["#b0272f", "#f69499"],
  "code-token-changed": ["#915900", "#eab34d"],
};

const neutralAliases = (neutrals: Palette): Palette => ({
  idle: neutrals.tertiaryLabel!,
  monitorMemory: neutrals.secondaryLabel!,
});

export const desktopPalette: Palette = {
  ...Object.fromEntries(
    Object.entries(brandColors).map(([name, values]) => [name, pair(values)]),
  ),
  ...desktopNeutrals,
  ...brandAliases,
  ...neutralAliases(desktopNeutrals),
  ...codeSyntaxColors,
};

/** Calibrated Warm Dark ANSI 16 palette for integrated xterm instances (WCAG AA >= 5.2:1 on `#161614`). */
export const terminalDarkAnsiPalette = {
  background: "#161614",
  foreground: "#ebe8e1",
  cursor: "#e38466",
  cursorAccent: "#161614",
  selectionBackground: "rgba(227, 132, 102, 0.24)",
  black: "#232320",
  red: "#f2747b",
  green: "#54c48c",
  yellow: "#eab34d",
  blue: "#78a9d6",
  magenta: "#cfa0d6",
  cyan: "#66c2cc",
  white: "#d8d4ca",
  brightBlack: "#7c7972",
  brightRed: "#f89aa0",
  brightGreen: "#7fe0af",
  brightYellow: "#f4cb7a",
  brightBlue: "#9ec4e8",
  brightMagenta: "#e0bde6",
  brightCyan: "#90d8e0",
  brightWhite: "#f6f4ef",
} as const;

/** Calibrated Warm Light ANSI 16 palette (WCAG AA >= 5.2:1 on `#faf9f6`). */
export const terminalLightAnsiPalette = {
  background: "#faf9f6",
  foreground: "#1a1918",
  cursor: "#ac4a2d",
  cursorAccent: "#faf9f6",
  selectionBackground: "rgba(172, 74, 45, 0.18)",
  black: "#1a1918",
  red: "#c43038",
  green: "#1d7849",
  yellow: "#915900",
  blue: "#2b5f8f",
  magenta: "#84437a",
  cyan: "#146c78",
  white: "#5b5852",
  brightBlack: "#64615b",
  brightRed: "#a3232a",
  brightGreen: "#155e38",
  brightYellow: "#754700",
  brightBlue: "#204b73",
  brightMagenta: "#6b3362",
  brightCyan: "#0f555f",
  brightWhite: "#11100f",
} as const;

/** Returns the active Light or Dark ANSI 16 palette for xterm instances. */
export function getTerminalAnsiPalette(
  theme: ResolvedTheme = getResolvedTheme(),
): typeof terminalLightAnsiPalette | typeof terminalDarkAnsiPalette {
  return theme === "light" ? terminalLightAnsiPalette : terminalDarkAnsiPalette;
}

/** Parses `#rrggbb`, `#rrggbbaa`, or `rgba(r, g, b, a)` into `[r, g, b, a]`. */
function parseColorRgba(color: string): [number, number, number, number] {
  const trimmed = color.trim();
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    const channel = (offset: number) => Number.parseInt(hex.slice(offset, offset + 2), 16);
    return [
      channel(0),
      channel(2),
      channel(4),
      hex.length === 8 ? channel(6) / 255 : 1,
    ];
  }
  const matches = trimmed.match(/[\d.]+/g);
  if (!matches || matches.length < 3) {
    throw new Error(`Unsupported color literal: ${color}`);
  }
  const [r, g, b, a = 1] = matches.map(Number);
  return [r!, g!, b!, a];
}

/** WCAG 2.1 relative luminance for `[r, g, b]` in `0..255`. */
function relativeLuminance([r, g, b]: readonly [number, number, number]): number {
  const linearize = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/** WCAG 2.1 contrast ratio of `foreground` alpha-composited over `background`. */
export function wcagContrast(foreground: string, background: string): number {
  const [br, bg, bb] = parseColorRgba(background);
  const [fr, fg, fb, fa] = parseColorRgba(foreground);
  const frontLum = relativeLuminance([
    fr * fa + br * (1 - fa),
    fg * fa + bg * (1 - fa),
    fb * fa + bb * (1 - fa),
  ]);
  const backLum = relativeLuminance([br, bg, bb]);
  return (Math.max(frontLum, backLum) + 0.05) / (Math.min(frontLum, backLum) + 0.05);
}

/** Resolves `"light" | "dark" | "system"` against system `prefers-color-scheme`. */
export function resolveThemeMode(mode: ThemeMode, prefersDark?: boolean): ResolvedTheme {
  if (mode === "light" || mode === "dark") return mode;
  const systemDark =
    prefersDark ??
    (typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  return systemDark ? "dark" : "light";
}

/** Reads the currently active resolved theme from `document.documentElement` or `matchMedia`. */
export function getResolvedTheme(): ResolvedTheme {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.theme;
    if (attr === "light" || attr === "dark") return attr;
  }
  return resolveThemeMode("system");
}

/**
 * Applies appearance mode to `:root` without wiping stored preferences on `matchMedia` events.
 * Uses CSS `color-scheme` + unregistered `light-dark()` custom properties (`tokens.css`) so
 * every L0–L6 surface and scoped dark well updates in 0ms without inline style loops.
 */
export function applyDesktopAppearance(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveThemeMode(mode);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.themeMode = mode;
    if (!root.dataset.platform) {
      root.dataset.platform = desktopPlatform;
    }
    if (mode === "system") {
      delete root.dataset.theme;
    } else {
      root.dataset.theme = mode;
    }
  }
  return resolved;
}
