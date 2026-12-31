import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { ClientStore } from "@linkshell/client-core";
import type { MachineInfo, MachineUpgradeStatus } from "@linkshell/wire";
import {
  I18nProvider,
  checkComputerRemoteUpgrade,
  engine,
  resetDesktopStorageForTests,
  resetRemoteUpgradeStoreForTests,
  setDesktopLocalePreference,
  type Computer,
  type Connection,
} from "../src/core";
import { ComputersFleetView } from "../src/features/shell/ComputersFleetView";
import { clearToasts, DialogProvider, toastStore } from "../src/primitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const remoteLinux: Computer = {
  key: "relay:linux-box",
  gateway: "wss://gateway.itool.tech",
  machine: {
    id: "machine-linux-01",
    name: "Prod Linux",
    online: true,
    platform: "linux",
    signKey: "linux-sign",
    boxKey: "linux-box",
    via: "account",
  },
};

describe("ComputersFleetView remote upgrade live progress UX", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetDesktopStorageForTests();
    resetRemoteUpgradeStoreForTests();
    clearToasts();
    setDesktopLocalePreference("zh");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    resetRemoteUpgradeStoreForTests();
    clearToasts();
    vi.restoreAllMocks();
  });

  it("shows immediate checking feedback, inline confirmation, live progress/logs, host restart reconnect, and completion", async () => {
    const checkDeferred = createDeferred<MachineUpgradeStatus>();
    const startDeferred = createDeferred<MachineUpgradeStatus>();
    const pushListeners = new Set<(status: MachineUpgradeStatus) => void>();

    const initialMachine: MachineInfo = {
      machineId: "m-linux",
      hostname: "Prod Linux",
      platform: "linux",
      hostVersion: "0.10.181",
      protocol: 5,
      capabilities: {
        remoteUpgrade: true,
        remoteUpgradeProgress: true,
      },
      agents: [],
    };

    const clientStore = createStore(() => ({
      status: "online" as "online" | "reconnecting",
      machine: initialMachine,
      sessions: {},
      sessionsLoaded: true,
    })) as unknown as ClientStore;

    let statusReply: MachineUpgradeStatus = {
      supported: true,
      mode: "automatic",
      channel: "npm",
      currentVersion: "0.10.181",
      latestVersion: "0.10.182",
      updateAvailable: true,
      activeTurns: 0,
      preservesAuth: true,
      state: "idle",
    };

    const mockConn: Connection = {
      computer: remoteLinux,
      link: {
        call: vi.fn((method: string, params?: { action?: string }) => {
          if (method === "machine.upgrade") {
            if (params?.action === "check") return checkDeferred.promise;
            if (params?.action === "start") return startDeferred.promise;
            return Promise.resolve(statusReply);
          }
          if (method === "machine.metrics") {
            return Promise.resolve({
              sampledAt: Date.now(),
              sampleIntervalMs: 5000,
              cpu: { usage: 12, cores: 8, model: "EPYC" },
              memory: { usedBytes: 4 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
            });
          }
          return Promise.resolve({});
        }),
        on: vi.fn((event: string, listener: (payload: MachineUpgradeStatus) => void) => {
          if (event === "machine.upgrade") pushListeners.add(listener);
          return () => {
            pushListeners.delete(listener);
          };
        }),
        reconnectNow: vi.fn(),
      } as unknown as Connection["link"],
      streams: { start: vi.fn(), stop: vi.fn() } as unknown as Connection["streams"],
      store: clientStore,
      sessions: { acquire: () => () => {}, evict: () => {}, close: () => {} } as unknown as Connection["sessions"],
    };

    vi.spyOn(engine, "retainComputer").mockReturnValue({
      connection: mockConn,
      release: vi.fn(),
    });
    engine.state.setState({
      computers: [remoteLinux],
      localComputer: undefined,
      connection: undefined,
      ready: true,
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <ComputersFleetView onRequestNewSession={() => {}} />
          </DialogProvider>
        </I18nProvider>,
      );
    });

    // Version is visible directly in the computer card metadata.
    expect(container.textContent).toContain("v0.10.181");

    // 1. Trigger check: IMMEDIATELY renders inline checking feedback before network responds!
    let checkPromise!: Promise<unknown>;
    await act(async () => {
      checkPromise = checkComputerRemoteUpgrade(remoteLinux, "Prod Linux", "0.10.181");
    });
    expect(container.querySelector('.fleet-upgrade-tray[data-stage="checking"]')).not.toBeNull();
    expect(container.textContent).toContain("正在检查新版本");

    // 2. Check resolves with available version -> inline confirmation with Update Now button.
    await act(async () => {
      checkDeferred.resolve(statusReply);
      await checkPromise;
    });
    expect(container.querySelector('.fleet-upgrade-tray[data-stage="available"]')).not.toBeNull();
    expect(container.textContent).toContain("v0.10.181 → v0.10.182");

    // 3. Click "立即更新" -> IMMEDIATELY transitions to starting progress bar before RPC resolves.
    const updateBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("立即更新"),
    );
    expect(updateBtn).toBeTruthy();
    await act(async () => {
      updateBtn!.click();
    });
    expect(container.querySelector('.fleet-upgrade-tray[data-stage="starting"]')).not.toBeNull();

    // 4. Start resolves -> running phase + live output + expandable logs.
    statusReply = {
      ...statusReply,
      state: "running",
      phase: "installing",
      progress: 46,
      targetVersion: "0.10.182",
      detail: "added 6 packages in 9s",
      logTail: ["npm install -g linkshell-cli@latest", "added 6 packages in 9s"],
    };
    await act(async () => {
      startDeferred.resolve(statusReply);
    });
    expect(container.querySelector('.fleet-upgrade-tray[data-stage="running"]')).not.toBeNull();
    expect(container.textContent).toContain("46%");
    expect(container.textContent).toContain("added 6 packages in 9s");

    const showLogsBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("查看日志"),
    );
    expect(showLogsBtn).toBeTruthy();
    await act(async () => {
      showLogsBtn!.click();
    });
    expect(container.querySelector(".fleet-upgrade-log")?.textContent).toContain("npm install -g linkshell-cli@latest");

    // 5. Push notification advances phase to restarting_host.
    await act(async () => {
      for (const listener of pushListeners) {
        listener({
          ...statusReply,
          phase: "restarting_host",
          progress: 84,
          detail: "Restarting host 0.10.181 → 0.10.182",
        });
      }
    });
    expect(container.textContent).toContain("84%");

    // 6. Host disconnects during restart -> tray stays visible in reconnecting stage!
    await act(async () => {
      (clientStore as unknown as { setState: (patch: Record<string, unknown>) => void }).setState({
        status: "reconnecting",
      });
    });
    expect(container.querySelector('.fleet-upgrade-tray[data-stage="reconnecting"]')).not.toBeNull();
    expect(container.textContent).toContain("正在重启远程主机并等待重连");

    // 7. Host reconnects on v0.10.182 -> immediately transitions to 100% succeeded + toast!
    await act(async () => {
      (clientStore as unknown as { setState: (patch: Record<string, unknown>) => void }).setState({
        status: "online",
        machine: { ...initialMachine, hostVersion: "0.10.182" },
      });
    });
    expect(container.querySelector('.fleet-upgrade-tray[data-stage="succeeded"]')).not.toBeNull();
    expect(container.textContent).toContain("已更新至 v0.10.182");
    expect(toastStore.getState().toasts.some((item) => item.tone === "ok" && item.message.includes("0.10.182"))).toBe(true);
  });
});
