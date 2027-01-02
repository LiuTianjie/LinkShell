import type { Computer } from "./computers";

export const EMPTY_PENDING_KEYS: ReadonlySet<string> = new Set();

/**
 * Synchronously hydrates retained connections during render from the shared connection pool
 * and active connection whenever retention turns on (e.g. returning from a session detail
 * screen or resuming from background). Without this, the first paint before effects run
 * sees an empty connection map and falsely falls back to gateway `machine.locked` banners.
 */
export function resolveRetainedConnections<C extends { key: string }>(params: {
  enabled: boolean;
  appForeground: boolean;
  computers: readonly { key: string }[];
  stateConnections: Record<string, C>;
  activeConnection: C;
  noComputerKey: string;
  getPooled: (key: string) => C | undefined;
}): Record<string, C> {
  const { enabled, appForeground, computers, stateConnections, activeConnection, noComputerKey, getPooled } = params;
  if (!enabled || !appForeground || computers.length === 0) {
    return Object.keys(stateConnections).length === 0 ? stateConnections : {};
  }

  let changed = false;
  let count = 0;
  const next: Record<string, C> = {};
  for (const computer of computers) {
    const conn =
      stateConnections[computer.key] ??
      getPooled(computer.key) ??
      (activeConnection.key !== noComputerKey && activeConnection.key === computer.key ? activeConnection : undefined);
    if (conn) {
      next[computer.key] = conn;
      count += 1;
      if (stateConnections[computer.key] !== conn) changed = true;
    }
  }
  if (!changed && count === Object.keys(stateConnections).length) {
    return stateConnections;
  }
  return next;
}

/**
 * Identifies connectable computers whose pooled connection has not yet been acquired
 * (for example, on the first render after returning from background before layout effects run).
 */
export function resolveRetainedPendingKeys<T extends { key: string }>(params: {
  enabled: boolean;
  appForeground: boolean;
  computers: readonly T[];
  resolvedConnections: Record<string, unknown>;
  isConnectable: (computer: T) => boolean;
}): ReadonlySet<string> {
  const { enabled, appForeground, computers, resolvedConnections, isConnectable } = params;
  if (!enabled || !appForeground || computers.length === 0) return EMPTY_PENDING_KEYS;
  let pending: Set<string> | undefined;
  for (const computer of computers) {
    if (!resolvedConnections[computer.key] && isConnectable(computer)) {
      pending ??= new Set();
      pending.add(computer.key);
    }
  }
  return pending ?? EMPTY_PENDING_KEYS;
}

/**
 * Resolves fallback status for a computer when no live pooled connection is mounted yet.
 * A connectable computer pending acquisition reports `connecting` rather than prematurely
 * flashing a password-lock banner based on the gateway's coarse `machine.locked` flag
 * (which does not know whether this device already holds a valid 7-day unlock token).
 */
export function resolveFallbackComputerState(
  computer: Computer,
  pendingAcquire: boolean,
): { connecting: boolean; locked: boolean } {
  if (pendingAcquire) {
    return { connecting: true, locked: false };
  }
  return {
    connecting: false,
    locked: computer.kind === "relay" && Boolean(computer.machine.locked),
  };
}
