import { useSyncExternalStore } from "react";

type Listener = () => void;

const listeners = new Set<Listener>();
let currentLevel = 0;

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Current normalized phone microphone level in `[0, 1]` outside React root context. */
export function getScreenMicLevel(): number {
  return currentLevel;
}

/** Updates the leaf mic meter store without re-rendering ScreenSessionProvider or route screens. */
export function setScreenMicLevel(next: number): void {
  const clamped = Number.isFinite(next) ? Math.max(0, Math.min(1, next)) : 0;
  if (clamped === currentLevel) return;
  currentLevel = clamped;
  for (const listener of listeners) listener();
}

/** Subscribes a leaf meter component to 16 Hz native microphone level updates. */
export function useScreenMicLevel(): number {
  return useSyncExternalStore(subscribe, getScreenMicLevel, getScreenMicLevel);
}
