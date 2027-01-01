import { Color } from "expo-router";
import { Appearance, DynamicColorIOS, Platform, type ColorValue } from "react-native";
import brandColors from "./brand-colors.json";

// iOS keeps native semantic colors. Android uses the matching brand palette
// as literals, resolved whenever a component reads a color during rendering.

/**
 * iOS system colours (they adapt to contrast settings and liquid glass). On
 * Android uses the same explicit light/dark values rather than Material
 * dynamic colour, so both platforms share one look.
 */
function system(ios: ColorValue, android: BrandName, web: string): ColorValue {
  if (Platform.OS === "ios") return ios;
  if (Platform.OS === "android") return brandColors[android][Appearance.getColorScheme() === "dark" ? 1 : 0];
  return web;
}

type BrandName = keyof typeof brandColors;

/**
 * LinkShell's own tints, light/dark. iOS resolves them with DynamicColorIOS;
 * Android's getters below select the same pair from the current appearance.
 */
function brand(name: BrandName): ColorValue {
  const [light, dark] = brandColors[name];
  if (Platform.OS === "ios") return DynamicColorIOS({ light, dark });
  return light;
}

const nativeColors = {
  label: system(Color.ios.label, "label", "#101014"),
  // Text a person reads keeps 4.5:1 on the page and on cards in both appearances. The system's
  // secondary and tertiary labels are 3.3:1 and 1.7:1 on the grouped background: fine for a
  // chevron, too faint for a summary line or a timestamp.
  secondaryLabel: brand("secondaryLabel"),
  tertiaryLabel: brand("tertiaryLabel"),
  /** Decoration only (chevrons, drag handles, dividers between words): never text that carries information. */
  quaternaryLabel: brand("quaternaryLabel"),
  placeholder: system(Color.ios.placeholderText, "placeholder", "#9394a0"),
  separator: system(Color.ios.separator, "separator", "#d9d9e0"),

  background: system(Color.ios.systemGroupedBackground, "background", "#f3f3f7"),
  card: system(Color.ios.secondarySystemGroupedBackground, "card", "#ffffff"),
  cardRaised: system(Color.ios.tertiarySystemGroupedBackground, "cardRaised", "#f6f6fa"),
  /**
   * Sheets sit above the page, so their surfaces are the elevated pair (iOS
   * swaps these in on its own inside a sheet; Android needs them spelled out,
   * or a dark sheet is black on black).
   */
  sheet: system(Color.ios.systemGroupedBackground, "sheet", "#f3f3f7"),
  sheetCard: system(Color.ios.secondarySystemGroupedBackground, "sheetCard", "#ffffff"),
  /** A raised surface on the plain (chat) background. */
  inset: system(Color.ios.secondarySystemBackground, "inset", "#f2f2f7"),
  plain: system(Color.ios.systemBackground, "plain", "#ffffff"),
  fill: system(Color.ios.tertiarySystemFill, "fill", "#ececf1"),
  fillStrong: system(Color.ios.secondarySystemFill, "fillStrong", "#e4e4eb"),

  accent: brand("accent"),
  /** Behind white text: dark mode's accent is light enough for text on black, too light under it. */
  accentFill: brand("accentFill"),
  onAccent: "#ffffff",
  accentSoft: brand("accentSoft"),
  /** The dimmed backdrop behind every modal dialog, sheet and menu; the same in both appearances. */
  scrim: "rgba(0,0,0,0.45)",

  // Status colours are LinkShell's own on every platform, not iOS system
  // orange/green/red: the desktop, web and Watch use the same values, and
  // they keep 4.5:1 as text on both backgrounds.
  running: brand("running"),
  waiting: brand("waiting"),
  /** Behind white text; dark mode's `waiting` is a text colour, too light under it. */
  waitingFill: brand("waitingFill"),
  waitingSoft: brand("waitingSoft"),
  ok: brand("ok"),
  okSoft: brand("okSoft"),
  danger: brand("danger"),
  dangerSoft: brand("dangerSoft"),

  userBubble: brand("userBubble"),
  code: brand("code"),
  codeText: brand("codeText"),
  diffAdd: brand("diffAdd"),
  diffDel: brand("diffDel"),
  diffAddText: brand("diffAddText"),
  diffDelText: brand("diffDelText"),
};

// Android's Fabric text colors are resolved/cached as integers. Recreating the
// navigation tree alone can still reuse an old PlatformColor result. Read the
// matching literal at render time instead; RootLayout remounts that tree on an
// appearance change. Getters also keep helpers from capturing the launch theme.
// iOS keeps semantic native colors (including contrast and elevated surfaces).
export const colors: typeof nativeColors = Platform.OS === "android"
  ? Object.defineProperties({ ...nativeColors }, Object.fromEntries(
      Object.entries(brandColors).map(([name, pair]) => [name, {
        enumerable: true,
        get: () => pair[Appearance.getColorScheme() === "dark" ? 1 : 0],
      }]),
    ))
  : nativeColors;

/** Plain-string colors for APIs that can't take native color objects. */
export const palette = {
  light: {
    label: "#101014",
    secondaryLabel: "#4f505b",
    tertiaryLabel: "#696a76",
    accent: brandColors.accent[0],
    code: "#f1f1f6",
    codeBorder: "rgba(16,16,28,0.08)",
    codeText: "#2a2b35",
    inlineCode: "#3a3b48",
    inlineCodeBackground: "rgba(16,16,28,0.06)",
    quote: "rgba(16,16,28,0.14)",
    tableHeader: "#f1f1f6",
    separator: "rgba(16,16,28,0.10)",
    danger: brandColors.danger[0],
    onAccent: "#ffffff",
    /** The unfilled part of a gauge (the context ring). */
    track: "rgba(16,16,28,0.12)",
    /** The segmented control's selected thumb, as the system draws it. */
    segmentThumb: "#ffffff",
    /** Floating chrome where there is no liquid glass: the solid surface, the tab bar's frosted wash, their edge and a selection inside. */
    chrome: "rgba(252,252,255,0.97)",
    chromeWash: "rgba(252,252,255,0.74)",
    chromeBorder: "rgba(10,12,40,0.08)",
    chromeSelected: "rgba(10,12,40,0.06)",
    syntax: { keyword: "#7c4ddb", string: "#0b7a5a", number: "#b35900", comment: "#9394a0", function: "#3556db", type: "#a0620a", constant: "#b35900", property: "#1e6ea8", tag: "#c2362f", attribute: "#b35900" },
  },
  dark: {
    label: "#f3f3f6",
    secondaryLabel: "#a6a7b3",
    tertiaryLabel: "#70717f",
    accent: brandColors.accent[1],
    code: "#1c1c22",
    codeBorder: "rgba(255,255,255,0.08)",
    codeText: "#e4e4ec",
    inlineCode: "#e4e4ec",
    inlineCodeBackground: "rgba(255,255,255,0.09)",
    quote: "rgba(255,255,255,0.18)",
    tableHeader: "#1c1c22",
    separator: "rgba(255,255,255,0.10)",
    danger: brandColors.danger[1],
    onAccent: "#ffffff",
    track: "rgba(255,255,255,0.15)",
    segmentThumb: "#636366",
    chrome: "rgba(38,39,46,0.97)",
    chromeWash: "rgba(36,37,44,0.72)",
    chromeBorder: "rgba(255,255,255,0.12)",
    chromeSelected: "rgba(255,255,255,0.10)",
    syntax: { keyword: "#c6a8ff", string: "#7fddb4", number: "#f2b978", comment: "#70717f", function: "#8fb4ff", type: "#f0c674", constant: "#f2b978", property: "#9fd4ff", tag: "#ff9a9a", attribute: "#f2b978" },
  },
};

export type Palette = (typeof palette)["light"];
