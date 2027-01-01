import { hasHostFeature, isFeatureUnsupportedError } from "@linkshell/client-core";
import { MACHINE_METRICS_HISTORY_LIMIT, MACHINE_METRICS_INTERVAL_MS, type MachineMetrics } from "@linkshell/wire";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { useClient, useConnection } from "./client";
import { describeActionError } from "./locale";

interface MetricsState {
  computer: string;
  metrics?: MachineMetrics;
  history: MachineMetrics[];
  error?: string;
  unsupported?: boolean;
}

/** The computer tab can stay mounted; only its visible, foreground instance polls. */
export function useMachineMetrics(mode: "full" | "power" | "off" = "full") {
  const { link, computer } = useConnection();
  const status = useClient((state) => state.status);
  const supported = useClient((state) => hasHostFeature(state.machine, "machineMetrics"));
  const [focused, setFocused] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<MetricsState>({ computer: computer.key, history: [] });
  useFocusEffect(useCallback(() => { setFocused(true); return () => setFocused(false); }, []));
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => setForeground(next === "active"));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    setState({ computer: computer.key, history: [] });
    if (mode === "off" || !focused || !foreground || status !== "online" || !supported) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let history: MachineMetrics[] = [];
    async function poll() {
      try {
        const { history: hostHistory, ...metrics } = await link.call("machine.metrics", {}, 10_000);
        if (disposed) return;
        if (mode === "power") {
          setState((prev) => {
            const a = prev.metrics?.power;
            const b = metrics.power;
            return a?.percent === b?.percent && a?.charging === b?.charging && a?.onBattery === b?.onBattery
              ? prev : { computer: computer.key, metrics, history: [] };
          });
        } else {
          history = [...(hostHistory ?? history).filter((entry) => entry.sampledAt < metrics.sampledAt && entry.sampledAt > metrics.sampledAt - MACHINE_METRICS_INTERVAL_MS * MACHINE_METRICS_HISTORY_LIMIT), metrics].slice(-MACHINE_METRICS_HISTORY_LIMIT);
          setState({ computer: computer.key, metrics, history });
        }
      } catch (reason) {
        if (disposed) return;
        const unsupported = isFeatureUnsupportedError(reason);
        setState({ computer: computer.key, history: [], unsupported, error: describeActionError(reason) });
        if (unsupported) return;
      }
      if (!disposed) timer = setTimeout(() => void poll(), MACHINE_METRICS_INTERVAL_MS);
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [link, computer.key, status, supported, focused, foreground, revision, mode]);
  const current = state.computer === computer.key && status === "online";
  return {
    metrics: current && supported ? state.metrics : undefined,
    history: current && supported ? state.history : [],
    error: current ? state.error : undefined,
    unavailable: status === "online" && (!supported || (current && state.unsupported)),
    online: status === "online",
    locked: status === "locked",
    retry: () => setRevision((value) => value + 1),
  };
}

export function metricPercent(used: number, total: number): number | null {
  return total > 0 ? Math.min(100, Math.max(0, used / total * 100)) : null;
}
