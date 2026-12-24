import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { createSessionPreferences } from "@linkshell/client-core";
import { readLocal, saveLocal, subscribeStorageReady } from "./storage";

export const sessionPreferences = createSessionPreferences({
  getItem: (key) => readLocal<string | null>(key, null),
  setItem: (key, value) => saveLocal(key, value),
});

export type SidebarSortMode = "project" | "recent";

const SIDEBAR_SORT_STORAGE_KEY = "desktopSidebarSort";
const PINNED_SESSIONS_STORAGE_KEY = "desktopPinnedSessions";

export function normalizeSidebarSortMode(value: unknown): SidebarSortMode {
  return value === "recent" ? "recent" : "project";
}

export function readSidebarSortMode(): SidebarSortMode {
  return normalizeSidebarSortMode(readLocal<string>(SIDEBAR_SORT_STORAGE_KEY, "project"));
}

export const sidebarSortStore = createStore<{ sortMode: SidebarSortMode }>(() => ({
  sortMode: readSidebarSortMode(),
}));

export function pinnedSessionKey(computerKey: string, sessionId: string): string {
  return `${computerKey}:${sessionId}`;
}

function normalizePinnedSessions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function readPinnedSessions(): string[] {
  return normalizePinnedSessions(readLocal<unknown>(PINNED_SESSIONS_STORAGE_KEY, []));
}

export const pinnedSessionsStore = createStore<{ keys: readonly string[] }>(() => ({
  keys: readPinnedSessions(),
}));

subscribeStorageReady(() => {
  sidebarSortStore.setState({ sortMode: readSidebarSortMode() });
  pinnedSessionsStore.setState({ keys: readPinnedSessions() });
});

export function setSidebarSortMode(sortMode: SidebarSortMode): void {
  const normalized = normalizeSidebarSortMode(sortMode);
  saveLocal(SIDEBAR_SORT_STORAGE_KEY, normalized);
  sidebarSortStore.setState({ sortMode: normalized });
}

export function isSessionPinned(
  computerKey: string,
  sessionId: string,
  keys: readonly string[] = pinnedSessionsStore.getState().keys,
): boolean {
  return keys.includes(pinnedSessionKey(computerKey, sessionId));
}

export function setSessionPinned(
  computerKey: string,
  sessionId: string,
  pinned: boolean,
): void {
  const key = pinnedSessionKey(computerKey, sessionId);
  const current = pinnedSessionsStore.getState().keys;
  const exists = current.includes(key);
  if (pinned === exists) return;
  const next = pinned ? [key, ...current] : current.filter((item) => item !== key);
  saveLocal(PINNED_SESSIONS_STORAGE_KEY, next);
  pinnedSessionsStore.setState({ keys: next });
}

export function togglePinnedSession(computerKey: string, sessionId: string): boolean {
  const nextPinned = !isSessionPinned(computerKey, sessionId);
  setSessionPinned(computerKey, sessionId, nextPinned);
  return nextPinned;
}

export function usePinnedSessions(): readonly string[] {
  return useStore(pinnedSessionsStore, (state) => state.keys);
}
