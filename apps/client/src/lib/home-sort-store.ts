import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";
import { normalizeHomeSortMode, type HomeSortMode } from "./home-sort";

export type HomeScope = "all" | "current";

export function normalizeHomeScope(value: unknown): HomeScope {
  if (value === "current") return "current";
  if (value === "all") return "all";
  return "all";
}

export function effectiveHomeScope(scope: HomeScope, computerCount: number): HomeScope {
  return computerCount > 1 ? scope : "current";
}

const SORT_KEY = "sessions.homeSort.v1";
const FOLDS_KEY = "sessions.projectFolds.v1";
const SCOPE_KEY = "sessions.homeScope.v1";
const COMPUTER_FOLDS_KEY = "sessions.computerFolds.v1";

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
let homeScope: HomeScope = "all";
let foldedGroups: Record<string, boolean> = {};
let foldedComputers: Record<string, boolean> = {};

function parseBoolMap(raw: string | null): Record<string, boolean> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") return {};
  const clean: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "boolean") clean[key] = value;
  }
  return clean;
}

try {
  sortMode = normalizeHomeSortMode(Storage.getItemSync(SORT_KEY));
  homeScope = normalizeHomeScope(Storage.getItemSync(SCOPE_KEY));
  foldedGroups = parseBoolMap(Storage.getItemSync(FOLDS_KEY));
  foldedComputers = parseBoolMap(Storage.getItemSync(COMPUTER_FOLDS_KEY));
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

export function getHomeScope(): HomeScope {
  return homeScope;
}

export function setHomeScope(next: HomeScope): void {
  const normalized = normalizeHomeScope(next);
  if (normalized === homeScope) return;
  homeScope = normalized;
  try {
    Storage.setItemSync(SCOPE_KEY, normalized);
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

export function toggleComputerGroupFolded(computerKey: string): boolean {
  const nextCollapsed = !foldedComputers[computerKey];
  const next = { ...foldedComputers };
  if (nextCollapsed) next[computerKey] = true;
  else delete next[computerKey];
  foldedComputers = next;
  try {
    Storage.setItemSync(COMPUTER_FOLDS_KEY, JSON.stringify(next));
  } catch {
    // Keep in memory for this session.
  }
  notify();
  return nextCollapsed;
}

const getSortSnapshot = () => sortMode;
const getScopeSnapshot = () => homeScope;
const getFoldsSnapshot = () => foldedGroups;
const getComputerFoldsSnapshot = () => foldedComputers;

export function useHomeSortMode(): HomeSortMode {
  return useSyncExternalStore(subscribe, getSortSnapshot, getSortSnapshot);
}

export function useHomeScope(): HomeScope {
  return useSyncExternalStore(subscribe, getScopeSnapshot, getScopeSnapshot);
}

export function useProjectGroupFolds(): Readonly<Record<string, boolean>> {
  return useSyncExternalStore(subscribe, getFoldsSnapshot, getFoldsSnapshot);
}

export function useComputerGroupFolds(): Readonly<Record<string, boolean>> {
  return useSyncExternalStore(subscribe, getComputerFoldsSnapshot, getComputerFoldsSnapshot);
}
