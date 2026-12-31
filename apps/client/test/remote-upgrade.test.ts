import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { ClientStore, HostLink } from "@linkshell/client-core";
import type { MachineInfo, MachineUpgradeStatus } from "@linkshell/wire";

vi.mock("@/lib/haptics", () => ({
  haptics: {
    selection: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  checkMobileRemoteUpgrade,
  mobileRemoteUpgradeStore,
  observeMobileRemoteUpgrade,
  resetMobileRemoteUpgradeStoreForTests,
  startMobileRemoteUpgrade,
} from "../src/lib/remote-upgrade-store";
import { toastStore } from "../src/lib/toast";

describe("mobile remote upgrade store", () => {
  beforeEach(() => {
    resetMobileRemoteUpgradeStoreForTests();
    toastStore.getState().clear();
  });

  afterEach(() => {
    resetMobileRemoteUpgradeStoreForTests();
    toastStore.getState().clear();
    vi.restoreAllMocks();
  });

  it("tracks immediate check, start, live push updates, host restart disconnect, and reconnect completion", async () => {
    const pushListeners = new Set<(status: MachineUpgradeStatus) => void>();
    const machine: MachineInfo = {
      machineId: "m-1",
      hostname: "Mac mini",
      platform: "darwin",
      hostVersion: "0.10.181",
      protocol: 5,
      capabilities: { remoteUpgrade: true, remoteUpgradeProgress: true },
      agents: [],
    };
    const store = createStore(() => ({
      status: "online" as "online" | "reconnecting",
      machine,
    })) as unknown as ClientStore;

    const baseStatus: MachineUpgradeStatus = {
      supported: true,
      mode: "automatic",
      channel: "brew",
      currentVersion: "0.10.181",
      latestVersion: "0.10.182",
      updateAvailable: true,
      activeTurns: 0,
      preservesAuth: true,
      state: "idle",
    };

    const link = {
      call: vi.fn(async (_method: string, params?: { action?: string }) => {
        if (params?.action === "start") {
          return {
            ...baseStatus,
            state: "running" as const,
            phase: "preparing" as const,
            progress: 12,
            targetVersion: "0.10.182",
          };
        }
        return baseStatus;
      }),
      on: vi.fn((event: string, listener: (payload: MachineUpgradeStatus) => void) => {
        if (event === "machine.upgrade") pushListeners.add(listener);
        return () => pushListeners.delete(listener);
      }),
    } as unknown as HostLink;

    const target = { computerKey: "relay:mac-mini", displayName: "Mac mini", link, store };
    const unsub = observeMobileRemoteUpgrade(target);

    try {
      const checked = await checkMobileRemoteUpgrade(target, "0.10.181");
      expect(checked.stage).toBe("available");
      expect(checked.targetVersion).toBe("0.10.182");

      const started = await startMobileRemoteUpgrade(target);
      expect(started.stage).toBe("running");
      expect(started.progress).toBe(12);

      for (const listener of pushListeners) {
        listener({
          ...baseStatus,
          state: "running",
          phase: "installing",
          progress: 55,
          targetVersion: "0.10.182",
          detail: "==> Pouring linkshell--0.10.182",
        });
      }
      expect(mobileRemoteUpgradeStore.getState().entries["relay:mac-mini"]?.progress).toBe(55);
      expect(mobileRemoteUpgradeStore.getState().entries["relay:mac-mini"]?.detail).toContain("Pouring");

      // Host disconnects to restart -> stays visible as reconnecting.
      (store as unknown as { setState: (patch: Record<string, unknown>) => void }).setState({
        status: "reconnecting",
      });
      expect(mobileRemoteUpgradeStore.getState().entries["relay:mac-mini"]?.stage).toBe("reconnecting");

      // Host reconnects on new version -> immediately succeeded + toast!
      (store as unknown as { setState: (patch: Record<string, unknown>) => void }).setState({
        status: "online",
        machine: { ...machine, hostVersion: "0.10.182" },
      });
      expect(mobileRemoteUpgradeStore.getState().entries["relay:mac-mini"]?.stage).toBe("succeeded");
      expect(mobileRemoteUpgradeStore.getState().entries["relay:mac-mini"]?.progress).toBe(100);
      expect(toastStore.getState().toasts.some((t) => t.tone === "ok")).toBe(true);
    } finally {
      unsub();
    }
  });
});
