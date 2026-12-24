import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";
import { normalizeHomeSortMode, type HomeSortMode } from "./home-sort";

const SORT_KEY = "sessions.homeSort.v1";
const FOLDS_KEY = "sessions.projectFolds.v1";

const listeners = new Set<() => void>();
function notify() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let sortMode: HomeSortMode = "recent";
let foldedGroups: Record<string, boolean> = {};

try {
  sortMode = normalizeHomeSortMode(Storage.getItemSync(SORT_KEY));
  const rawFolds = Storage.getItemSync(FOLDS_KEY);
  if (rawFolds) {
    const parsed: unknown = JSON.parse(rawFolds);
    if (parsed && typeof parsed === "object") {
      const clean: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "boolean") clean[key] = value;
      }
      foldedGroups = clean;
    }
  }
} catch {
  // Missing storage must never block rendering the session list.
}

export function getHomeSortMode(): HomeSortMode {
  return sortMode;
}

export function setHomeSortMode(next: HomeSortMode): void {
  const normalized = normalizeHomeSortMode(next);
  if (normalized === sortMode) return;
  sortMode = normalized;
  try {
    Storage.setItemSync(SORT_KEY, normalized);
  } catch {
    // Keep in memory for this session.
  }
  notify();
}

export function toggleProjectGroupFolded(groupKey: string): boolean {
  const nextCollapsed = !foldedGroups[groupKey];
  const next = { ...foldedGroups };
  if (nextCollapsed) next[groupKey] = true;
  else delete next[groupKey];
  foldedGroups = next;
  try {
    Storage.setItemSync(FOLDS_KEY, JSON.stringify(next));
  } catch {
    // Keep in memory for this session.
  }
  notify();
  return nextCollapsed;
}

const getSortSnapshot = () => sortMode;
const getFoldsSnapshot = () => foldedGroups;

export function useHomeSortMode(): HomeSortMode {
  return useSyncExternalStore(subscribe, getSortSnapshot, getSortSnapshot);
}

export function useProjectGroupFolds(): Readonly<Record<string, boolean>> {
  return useSyncExternalStore(subscribe, getFoldsSnapshot, getFoldsSnapshot);
}
