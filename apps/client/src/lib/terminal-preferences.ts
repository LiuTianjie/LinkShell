import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";

export const TERMINAL_FONT_MIN = 6;
export const TERMINAL_FONT_MAX = 32;
export const TERMINAL_FONT_DEFAULT = 9;
const FONT_KEY = "terminal.font-size";
const listeners = new Set<() => void>();
export function terminalFontSize(value: number): number {
  return Number.isFinite(value) ? Math.min(TERMINAL_FONT_MAX, Math.max(TERMINAL_FONT_MIN, Math.round(value))) : TERMINAL_FONT_DEFAULT;
}
let current = TERMINAL_FONT_DEFAULT;
try {
  const stored = Storage.getItemSync(FONT_KEY);
  if (stored !== null) current = terminalFontSize(Number(stored));
} catch { /* A missing preference must not prevent opening a terminal. */ }

export function setTerminalFontSize(value: number): void {
  const size = terminalFontSize(value);
  if (size === current) return;
  current = size;
  try { Storage.setItemSync(FONT_KEY, String(size)); } catch { /* Keep the selection for this app run. */ }
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => current;
export function useTerminalFontSize(): number { return useSyncExternalStore(subscribe, snapshot, snapshot); }

// A phone launches a persistent shell. Giving it host-side session ownership
// would delete its recording on exit. Remember only explicit origins locally.
const ORIGINS_KEY = "terminal.origins.v1";
const origins = new Map<string, string>();
try {
  const saved: unknown = JSON.parse(Storage.getItemSync(ORIGINS_KEY) ?? "[]");
  if (Array.isArray(saved)) {
    for (const pair of saved.slice(-128)) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") origins.set(pair[0], pair[1]);
    }
  }
} catch { /* Older installations have no origin index. */ }

export function terminalOrigin(computer: string, terminal: string) {
  return origins.get(JSON.stringify([computer, terminal]));
}

export function rememberTerminalOrigin(computer: string, terminal: string, session: string | undefined) {
  const key = JSON.stringify([computer, terminal]);
  if (session) origins.set(key, session);
  else if (!origins.delete(key)) return;
  if (origins.size > 128) origins.delete(origins.keys().next().value!);
  try { Storage.setItemSync(ORIGINS_KEY, JSON.stringify([...origins])); } catch { /* Retain for this run. */ }
}
