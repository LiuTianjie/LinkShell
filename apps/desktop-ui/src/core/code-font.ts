import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { desktopPlatform } from "../bridge/desktop-bridge";
import { STORAGE_KEYS, readLocal, saveLocal, subscribeStorageReady } from "./storage";

export const MIN_CODE_FONT_SIZE = 10;
export const MAX_CODE_FONT_SIZE = 24;
export const DEFAULT_CODE_FONT_SIZE = 13;

export const CODE_FONT_PRESET_IDS = [
  "system",
  "JetBrains Mono",
  "Fira Code",
  "Cascadia Mono",
  "SF Mono",
  "Menlo",
  "Monaco",
  "Consolas",
  "Maple Mono",
  "Sarasa Mono SC",
  "Source Code Pro",
  "IBM Plex Mono",
  "custom",
] as const;

export type CodeFontPreset = (typeof CODE_FONT_PRESET_IDS)[number];

/**
 * Default cross-platform monospace stacks: every Western monospace family and `ui-monospace`
 * precedes CJK sans-serif fallbacks so ASCII/Latin glyphs never hit proportional CJK fonts,
 * while CJK comments still avoid serif Songti/SimSun before the final `monospace` keyword.
 */
export const DEFAULT_MONO_FONT_STACK =
  'ui-monospace, "SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, "Liberation Mono", "DejaVu Sans Mono", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", monospace';

export const WINDOWS_MONO_FONT_STACK =
  '"Cascadia Mono", "JetBrains Mono", Consolas, ui-monospace, "Liberation Mono", "Microsoft YaHei UI", "PingFang SC", monospace';

const PRESET_FONT_PREFIX: Record<Exclude<CodeFontPreset, "system" | "custom">, string> = {
  "JetBrains Mono": '"JetBrains Mono", "JetBrainsMono Nerd Font", "JetBrainsMono NF"',
  "Fira Code": '"Fira Code", "FiraCode Nerd Font", "FiraCode NF"',
  "Cascadia Mono": '"Cascadia Mono", "Cascadia Code", "CaskaydiaCove Nerd Font"',
  "SF Mono": 'ui-monospace, "SF Mono", Menlo',
  Menlo: "Menlo",
  Monaco: "Monaco",
  Consolas: "Consolas",
  "Maple Mono": '"Maple Mono", "Maple Mono NF", "Maple Mono SC NF"',
  "Sarasa Mono SC": '"Sarasa Mono SC", "Sarasa Term SC"',
  "Source Code Pro": '"Source Code Pro", "SauceCodePro Nerd Font"',
  "IBM Plex Mono": '"IBM Plex Mono"',
};

const DISALLOWED_GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);

export function isCodeFontPreset(value: unknown): value is CodeFontPreset {
  return (
    typeof value === "string" &&
    (CODE_FONT_PRESET_IDS as readonly string[]).includes(value)
  );
}

export function clampCodeFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_CODE_FONT_SIZE;
  return Math.max(MIN_CODE_FONT_SIZE, Math.min(MAX_CODE_FONT_SIZE, Math.round(size)));
}

export function codeLineHeightPx(fontSize: number): number {
  const clamped = clampCodeFontSize(fontSize);
  return Math.max(16, Math.round(clamped * 1.54));
}

function resolveBaseMonoStack(platform?: string): string {
  const activePlatform =
    platform ??
    (typeof document !== "undefined" ? document.documentElement.dataset.platform : undefined) ??
    desktopPlatform;
  return activePlatform === "windows" ? WINDOWS_MONO_FONT_STACK : DEFAULT_MONO_FONT_STACK;
}

/** Sanitizes user-supplied comma-separated font family names into safe CSS family tokens. */
export function sanitizeCustomFontFamilies(raw: string): string {
  if (typeof raw !== "string") return "";
  const formatted: string[] = [];
  for (const part of raw.split(",")) {
    const cleaned = part
      .replace(/["'\\{};\r\n<>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (DISALLOWED_GENERIC_FAMILIES.has(lower)) continue;
    if (lower === "ui-monospace" || lower === "monospace") {
      formatted.push(lower);
    } else {
      formatted.push(`"${cleaned}"`);
    }
  }
  return formatted.join(", ");
}

export function buildCodeFontFamily(
  preset: CodeFontPreset,
  customFamily: string,
  platform?: string,
): string {
  const baseStack = resolveBaseMonoStack(platform);
  if (preset === "system") return baseStack;
  if (preset === "custom") {
    const sanitized = sanitizeCustomFontFamilies(customFamily);
    return sanitized ? `${sanitized}, ${baseStack}` : baseStack;
  }
  const prefix = PRESET_FONT_PREFIX[preset];
  return prefix ? `${prefix}, ${baseStack}` : baseStack;
}

export function readCodeFontSize(): number {
  const storedCode = readLocal<number | undefined>(STORAGE_KEYS.codeFontSize, undefined);
  if (typeof storedCode === "number" && Number.isFinite(storedCode)) {
    return clampCodeFontSize(storedCode);
  }
  const storedTerm = readLocal<number | undefined>(STORAGE_KEYS.terminalFontSize, undefined);
  if (typeof storedTerm === "number" && Number.isFinite(storedTerm)) {
    return clampCodeFontSize(storedTerm);
  }
  return DEFAULT_CODE_FONT_SIZE;
}

export function readCodeFontPreset(): CodeFontPreset {
  const stored = readLocal<unknown>(STORAGE_KEYS.codeFontPreset, "system");
  return isCodeFontPreset(stored) ? stored : "system";
}

export function readCodeFontCustomFamily(): string {
  const stored = readLocal<unknown>(STORAGE_KEYS.codeFontCustom, "");
  return typeof stored === "string" ? stored : "";
}

export interface CodeFontState {
  preset: CodeFontPreset;
  customFamily: string;
  fontSize: number;
  lineHeightPx: number;
  fontFamily: string;
}

function computeState(
  preset: CodeFontPreset,
  customFamily: string,
  fontSize: number,
): CodeFontState {
  const clamped = clampCodeFontSize(fontSize);
  return {
    preset,
    customFamily,
    fontSize: clamped,
    lineHeightPx: codeLineHeightPx(clamped),
    fontFamily: buildCodeFontFamily(preset, customFamily),
  };
}

export function applyCodeFontToDocument(state: CodeFontState): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const hasExplicitFont =
    state.preset !== "system" &&
    (state.preset !== "custom" || sanitizeCustomFontFamilies(state.customFamily).length > 0);
  if (hasExplicitFont) {
    root.style.setProperty("--ls-custom-font-mono", state.fontFamily);
  } else {
    root.style.removeProperty("--ls-custom-font-mono");
  }
  root.style.setProperty("--ls-code-font-size", `${state.fontSize}px`);
  root.style.setProperty("--ls-code-line-height", `${state.lineHeightPx}px`);
}

function readStateFromStorage(): CodeFontState {
  return computeState(
    readCodeFontPreset(),
    readCodeFontCustomFamily(),
    readCodeFontSize(),
  );
}

export const codeFontStore = createStore<CodeFontState>(() => readStateFromStorage());

export function syncCodeFontFromStorage(): CodeFontState {
  const next = readStateFromStorage();
  const prev = codeFontStore.getState();
  if (
    prev.preset !== next.preset ||
    prev.customFamily !== next.customFamily ||
    prev.fontSize !== next.fontSize ||
    prev.lineHeightPx !== next.lineHeightPx ||
    prev.fontFamily !== next.fontFamily
  ) {
    codeFontStore.setState(next);
  }
  applyCodeFontToDocument(next);
  return next;
}

export function setCodeFontPreset(preset: CodeFontPreset): CodeFontState {
  const validPreset = isCodeFontPreset(preset) ? preset : "system";
  saveLocal(STORAGE_KEYS.codeFontPreset, validPreset);
  const current = codeFontStore.getState();
  const next = computeState(validPreset, current.customFamily, current.fontSize);
  codeFontStore.setState(next);
  applyCodeFontToDocument(next);
  return next;
}

export function setCodeFontCustomFamily(customFamily: string): CodeFontState {
  saveLocal(STORAGE_KEYS.codeFontCustom, customFamily);
  const current = codeFontStore.getState();
  const next = computeState(current.preset, customFamily, current.fontSize);
  codeFontStore.setState(next);
  applyCodeFontToDocument(next);
  return next;
}

export function setCodeFontSize(size: number): number {
  const clamped = clampCodeFontSize(size);
  saveLocal(STORAGE_KEYS.codeFontSize, clamped);
  saveLocal(STORAGE_KEYS.terminalFontSize, clamped);
  const current = codeFontStore.getState();
  const next = computeState(current.preset, current.customFamily, clamped);
  codeFontStore.setState(next);
  applyCodeFontToDocument(next);
  return clamped;
}

export function stepCodeFontSize(delta: number): number {
  return setCodeFontSize(codeFontStore.getState().fontSize + delta);
}

export function resetCodeFontPreferences(): CodeFontState {
  saveLocal(STORAGE_KEYS.codeFontPreset, "system");
  saveLocal(STORAGE_KEYS.codeFontCustom, "");
  saveLocal(STORAGE_KEYS.codeFontSize, DEFAULT_CODE_FONT_SIZE);
  saveLocal(STORAGE_KEYS.terminalFontSize, DEFAULT_CODE_FONT_SIZE);
  const next = computeState("system", "", DEFAULT_CODE_FONT_SIZE);
  codeFontStore.setState(next);
  applyCodeFontToDocument(next);
  return next;
}

export function useCodeFontPreferences(): CodeFontState {
  return useStore(codeFontStore);
}

subscribeStorageReady(() => {
  syncCodeFontFromStorage();
});
