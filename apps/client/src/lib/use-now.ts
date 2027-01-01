import { useEffect, useState, useSyncExternalStore } from "react";

/** The current time, refreshed every `intervalMs` (never when null) — for relative timestamps. */
export function useNow(intervalMs: number | null = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs === null) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const listeners = new Set<() => void>();
let tick: ReturnType<typeof setInterval> | undefined;
let current = Date.now();
function subscribeClock(listener: () => void) {
  listeners.add(listener);
  if (!tick) {
    current = Date.now();
    tick = setInterval(() => {
      current = Date.now();
      for (const notify of listeners) notify();
    }, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearInterval(tick);
      tick = undefined;
    }
  };
}
const paused = () => () => {};

/** Share a single timer and notify React only when the displayed value changes. */
export function useClockValue<T>(select: (now: number) => T, enabled = true): T {
  const read = () => select(current);
  return useSyncExternalStore(enabled ? subscribeClock : paused, read, read);
}
