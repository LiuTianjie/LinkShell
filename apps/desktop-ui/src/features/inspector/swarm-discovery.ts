import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  RPC_METHOD_NOT_FOUND,
  RpcError,
  type MethodResult,
  type SwarmSnapshot,
} from "@linkshell/wire";
import type { Connection } from "../../core/connections";
import { mergeSwarmSnapshot } from "./swarm-graph";

export interface SwarmDiscoveryEntry {
  status: "idle" | "loading" | "found" | "none" | "unsupported";
  snapshot: SwarmSnapshot | null;
  probedWithSignal: boolean;
}

interface SwarmDiscoveryState {
  byScope: Record<string, SwarmDiscoveryEntry>;
  unsupportedComputers: Record<string, boolean>;
}

export const DEFAULT_DISCOVERY_ENTRY: SwarmDiscoveryEntry = {
  status: "idle",
  snapshot: null,
  probedWithSignal: false,
};

export const swarmDiscoveryStore = createStore<SwarmDiscoveryState>(() => ({
  byScope: {},
  unsupportedComputers: {},
}));

const inFlightProbes = new Map<string, Promise<void>>();

export function swarmScopeKey(computerKey: string, sessionId: string): string {
  return `${computerKey || "default"}::${sessionId}`;
}

export function resetSwarmDiscoveryForTests(): void {
  inFlightProbes.clear();
  swarmDiscoveryStore.setState({
    byScope: {},
    unsupportedComputers: {},
  });
}

export function isSwarmUnsupportedError(error: unknown): boolean {
  if (error instanceof RpcError) {
    return (
      error.code === RPC_METHOD_NOT_FOUND ||
      error.appCode === "host_outdated" ||
      error.appCode === "not_supported"
    );
  }
  if (typeof error === "object" && error !== null) {
    const rec = error as { code?: unknown; appCode?: unknown };
    if (rec.code === RPC_METHOD_NOT_FOUND) return true;
    if (rec.appCode === "host_outdated" || rec.appCode === "not_supported") {
      return true;
    }
  }
  return false;
}

export async function callLoadSwarm(
  connection: Connection,
  sessionId: string,
  options?: { afterSeq?: number; postSeq?: number; screenshotPath?: string },
): Promise<MethodResult<"sessions.swarm">> {
  const storeState = connection.store.getState();
  if (typeof storeState.loadSwarm === "function") {
    return await storeState.loadSwarm(sessionId, options);
  }
  const result = await connection.link.call("sessions.swarm", {
    sessionId,
    ...options,
  });
  return result ?? { swarm: null };
}

export function updateSwarmDiscoverySnapshot(
  computerKey: string,
  sessionId: string,
  incoming: SwarmSnapshot | null,
): SwarmSnapshot | null {
  const key = swarmScopeKey(computerKey, sessionId);
  let nextSnapshot: SwarmSnapshot | null = null;
  swarmDiscoveryStore.setState((state) => {
    const existing = state.byScope[key];
    nextSnapshot = incoming
      ? mergeSwarmSnapshot(existing?.snapshot ?? null, incoming)
      : null;
    return {
      byScope: {
        ...state.byScope,
        [key]: {
          status: nextSnapshot ? "found" : "none",
          snapshot: nextSnapshot,
          probedWithSignal: existing?.probedWithSignal ?? false,
        },
      },
    };
  });
  return nextSnapshot;
}

export function markSwarmComputerUnsupported(
  computerKey: string,
  sessionId?: string,
): void {
  const owner = computerKey || "default";
  swarmDiscoveryStore.setState((state) => ({
    unsupportedComputers: {
      ...state.unsupportedComputers,
      [owner]: true,
    },
    ...(sessionId
      ? {
          byScope: {
            ...state.byScope,
            [swarmScopeKey(owner, sessionId)]: {
              status: "unsupported",
              snapshot: null,
              probedWithSignal: true,
            },
          },
        }
      : {}),
  }));
}

export interface UseSwarmDiscoveryParams {
  computerKey: string;
  sessionId?: string;
  connection?: Connection;
  online: boolean;
  sessionAgent?: string;
  viewTurnMode?: string;
  hasSwarmSubagent?: boolean;
}

export function useSwarmDiscovery({
  computerKey,
  sessionId,
  connection,
  online,
  sessionAgent,
  viewTurnMode,
  hasSwarmSubagent = false,
}: UseSwarmDiscoveryParams): SwarmDiscoveryEntry {
  const owner = computerKey || "default";
  const scopeKey = sessionId ? swarmScopeKey(owner, sessionId) : "";

  const entry = useStore(swarmDiscoveryStore, (state) =>
    scopeKey
      ? (state.byScope[scopeKey] ?? DEFAULT_DISCOVERY_ENTRY)
      : DEFAULT_DISCOVERY_ENTRY,
  );
  const computerUnsupported = useStore(
    swarmDiscoveryStore,
    (state) => Boolean(state.unsupportedComputers[owner]),
  );

  const hasLiveSignal = Boolean(viewTurnMode === "swarm" || hasSwarmSubagent);
  const shouldProbe = Boolean(
    sessionId &&
      connection &&
      online &&
      !computerUnsupported &&
      (sessionAgent === "antigravity" || hasLiveSignal),
  );

  useEffect(() => {
    if (!shouldProbe || !sessionId || !connection) return undefined;
    const key = swarmScopeKey(owner, sessionId);
    const current = swarmDiscoveryStore.getState().byScope[key];
    if (current?.status === "unsupported" || current?.status === "loading") {
      return undefined;
    }
    if (current?.status === "found") return undefined;
    if (current?.status === "none" && (!hasLiveSignal || current.probedWithSignal)) {
      return undefined;
    }
    if (inFlightProbes.has(key)) return undefined;

    swarmDiscoveryStore.setState((state) => ({
      byScope: {
        ...state.byScope,
        [key]: {
          status: "loading",
          snapshot: state.byScope[key]?.snapshot ?? null,
          probedWithSignal: hasLiveSignal,
        },
      },
    }));

    const task = (async () => {
      try {
        const res = await callLoadSwarm(connection, sessionId, { afterSeq: 0 });
        const incoming = res?.swarm ?? null;
        swarmDiscoveryStore.setState((state) => ({
          byScope: {
            ...state.byScope,
            [key]: {
              status: incoming ? "found" : "none",
              snapshot: incoming
                ? mergeSwarmSnapshot(state.byScope[key]?.snapshot ?? null, incoming)
                : null,
              probedWithSignal: hasLiveSignal,
            },
          },
        }));
      } catch (err) {
        if (isSwarmUnsupportedError(err)) {
          markSwarmComputerUnsupported(owner, sessionId);
        } else {
          swarmDiscoveryStore.setState((state) => ({
            byScope: {
              ...state.byScope,
              [key]: {
                status: "idle",
                snapshot: state.byScope[key]?.snapshot ?? null,
                probedWithSignal: false,
              },
            },
          }));
        }
      } finally {
        inFlightProbes.delete(key);
      }
    })();

    inFlightProbes.set(key, task);
    return undefined;
  }, [connection, hasLiveSignal, owner, sessionId, shouldProbe]);

  if (computerUnsupported) {
    return { status: "unsupported", snapshot: null, probedWithSignal: true };
  }
  return entry;
}

export function countActiveSwarmMembers(
  swarm: SwarmSnapshot | null | undefined,
): number {
  if (!swarm) return 0;
  return swarm.members.filter((m) => m.state !== "killed" && !m.killed).length;
}
