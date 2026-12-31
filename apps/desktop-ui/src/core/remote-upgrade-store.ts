import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  applyRemoteUpgradeDisconnect,
  applyRemoteUpgradeError,
  applyRemoteUpgradeHostVersion,
  applyRemoteUpgradeStatus,
  beginRemoteUpgradeCheck,
  beginRemoteUpgradeStart,
  hasHostFeature,
  isRemoteUpgradeInFlight,
  isRemoteUpgradeRunning,
  isStatusActionUnsupportedError,
  type RemoteUpgradeEntry,
} from "@linkshell/client-core";
import type { MachineUpgradeStatus } from "@linkshell/wire";
import { showToast } from "../primitives/toast-store";
import { type Computer, type Connection } from "./connections";
import { engine } from "./engine";
import { getDesktopLocale, translateDesktop } from "./i18n";
import { describeActionError } from "./session-actions";

export interface RemoteUpgradeStoreState {
  entries: Record<string, RemoteUpgradeEntry>;
}

export const remoteUpgradeStore = createStore<RemoteUpgradeStoreState>(() => ({
  entries: {},
}));

interface ActiveTracker {
  computerKey: string;
  displayName: string;
  retained: ReturnType<typeof engine.retainComputer>;
  unsubNotification: () => void;
  unsubStore: () => void;
  unsubEngine: () => void;
  pollTimer?: ReturnType<typeof setTimeout>;
  tickTimer?: ReturnType<typeof setInterval>;
  polling: boolean;
  disposed: boolean;
  wasOnlineInEngine: boolean;
}

const trackers = new Map<string, ActiveTracker>();
const RECONNECT_LONG_WAIT_MS = 180_000;
const STATUS_POLL_MS = 1_500;
const LEGACY_POLL_MS = 4_000;
const INTERACTIVE_POLL_MS = 5_000;

function setEntry(computerKey: string, entry: RemoteUpgradeEntry | undefined): void {
  remoteUpgradeStore.setState((state) => {
    const next = { ...state.entries };
    if (entry) next[computerKey] = entry;
    else delete next[computerKey];
    return { entries: next };
  });
}

function getEntry(computerKey: string): RemoteUpgradeEntry | undefined {
  return remoteUpgradeStore.getState().entries[computerKey];
}

function stopTracker(computerKey: string): void {
  const tracker = trackers.get(computerKey);
  if (!tracker) return;
  tracker.disposed = true;
  trackers.delete(computerKey);
  if (tracker.pollTimer !== undefined) clearTimeout(tracker.pollTimer);
  if (tracker.tickTimer !== undefined) clearInterval(tracker.tickTimer);
  try {
    tracker.unsubNotification();
  } catch {}
  try {
    tracker.unsubStore();
  } catch {}
  try {
    tracker.unsubEngine();
  } catch {}
  try {
    tracker.retained.release();
  } catch {}
}

function notifyTerminalOutcome(
  prev: RemoteUpgradeEntry | undefined,
  next: RemoteUpgradeEntry,
  displayName: string,
): void {
  const locale = getDesktopLocale();
  if (next.stage === "succeeded" && prev?.stage !== "succeeded") {
    showToast({
      tone: "ok",
      message: translateDesktop(locale, "desktop.fleet.remoteUpgradeDone", {
        name: displayName,
        version: next.targetVersion ?? next.status?.currentVersion ?? "",
      }),
    });
  } else if (
    next.stage === "failed" &&
    prev?.stage !== "failed" &&
    prev &&
    isRemoteUpgradeRunning(prev.stage)
  ) {
    showToast({
      tone: "danger",
      message:
        next.error ??
        translateDesktop(locale, "desktop.fleet.remoteUpgradeFailedToast", {
          name: displayName,
        }),
    });
  }
}

function ensureTracker(computer: Computer, displayName: string): ActiveTracker {
  const existing = trackers.get(computer.key);
  if (existing && !existing.disposed) {
    existing.displayName = displayName;
    return existing;
  }

  const retained = engine.retainComputer(computer, { metadataOnly: true });
  const conn = retained.connection;
  const tracker: ActiveTracker = {
    computerKey: computer.key,
    displayName,
    retained,
    unsubNotification: () => {},
    unsubStore: () => {},
    unsubEngine: () => {},
    polling: false,
    disposed: false,
    wasOnlineInEngine: computer.machine.online,
  };
  trackers.set(computer.key, tracker);

  const schedulePoll = (delayMs?: number) => {
    if (tracker.disposed) return;
    if (tracker.pollTimer !== undefined) clearTimeout(tracker.pollTimer);
    const current = getEntry(computer.key);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(computer.key);
      return;
    }
    const interval =
      delayMs ??
      (current.stage === "interactive"
        ? INTERACTIVE_POLL_MS
        : current.legacyHost
          ? LEGACY_POLL_MS
          : STATUS_POLL_MS);
    tracker.pollTimer = setTimeout(() => {
      tracker.pollTimer = undefined;
      void pollOnce();
    }, interval);
  };

  const applyUpdate = (status: MachineUpgradeStatus) => {
    if (tracker.disposed) return;
    const prev = getEntry(computer.key);
    const next = applyRemoteUpgradeStatus(computer.key, prev, status);
    setEntry(computer.key, next);
    notifyTerminalOutcome(prev, next, tracker.displayName);
    if (!isRemoteUpgradeRunning(next.stage)) {
      stopTracker(computer.key);
    }
  };

  const pollOnce = async () => {
    if (tracker.disposed || tracker.polling) return;
    const current = getEntry(computer.key);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(computer.key);
      return;
    }
    const connState = conn.store.getState();
    if (connState.status !== "online") {
      // Wait for reconnect; update long-wait hint if offline for a long time.
      const disconnected = applyRemoteUpgradeDisconnect(current);
      if (disconnected && disconnected !== current) {
        setEntry(computer.key, disconnected);
      }
      schedulePoll(STATUS_POLL_MS);
      return;
    }

    // Check hostVersion immediately before issuing an RPC: a newly restarted host already reports
    // its upgraded version in `machine.info`.
    const versionChecked = applyRemoteUpgradeHostVersion(current, connState.machine?.hostVersion);
    if (versionChecked && versionChecked !== current) {
      setEntry(computer.key, versionChecked);
      if (versionChecked.stage === "succeeded") {
        notifyTerminalOutcome(current, versionChecked, tracker.displayName);
        stopTracker(computer.key);
        return;
      }
    }

    tracker.polling = true;
    try {
      const latestEntry = getEntry(computer.key);
      if (!latestEntry || !isRemoteUpgradeRunning(latestEntry.stage)) {
        stopTracker(computer.key);
        return;
      }
      const supportsStatus =
        !latestEntry.legacyHost &&
        hasHostFeature(connState.machine, "remoteUpgradeProgress");
      const action = supportsStatus ? "status" : "check";
      const status = await conn.link.call("machine.upgrade", { action }, 15_000);
      if (tracker.disposed) return;
      applyUpdate(status);
    } catch (error) {
      if (tracker.disposed) return;
      const latestEntry = getEntry(computer.key);
      if (!latestEntry || !isRemoteUpgradeRunning(latestEntry.stage)) {
        stopTracker(computer.key);
        return;
      }
      if (isStatusActionUnsupportedError(error) && !latestEntry.legacyHost) {
        setEntry(computer.key, { ...latestEntry, legacyHost: true });
        schedulePoll(500);
        return;
      }
      // Transient transport close / offline during Host restart is expected: mark reconnecting.
      if (conn.store.getState().status !== "online") {
        const disconnected = applyRemoteUpgradeDisconnect(latestEntry);
        if (disconnected) setEntry(computer.key, disconnected);
      }
    } finally {
      tracker.polling = false;
      if (!tracker.disposed) {
        const after = getEntry(computer.key);
        if (after && isRemoteUpgradeRunning(after.stage)) {
          schedulePoll();
        } else {
          stopTracker(computer.key);
        }
      }
    }
  };

  tracker.unsubNotification =
    typeof conn.link.on === "function"
      ? conn.link.on("machine.upgrade", (status) => {
          applyUpdate(status);
        })
      : () => {};

  let lastStatus = conn.store.getState().status;
  let lastVersion = conn.store.getState().machine?.hostVersion;
  tracker.unsubStore = conn.store.subscribe((state) => {
    if (tracker.disposed) return;
    const current = getEntry(computer.key);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(computer.key);
      return;
    }
    const statusChanged = state.status !== lastStatus;
    const versionChanged = state.machine?.hostVersion !== lastVersion;
    lastStatus = state.status;
    lastVersion = state.machine?.hostVersion;

    if (state.status !== "online") {
      if (statusChanged && (state.status === "reconnecting" || state.status === "connecting" || state.status === "stopped")) {
        const next = applyRemoteUpgradeDisconnect(current);
        if (next && next !== current) setEntry(computer.key, next);
      }
      return;
    }

    if (statusChanged || versionChanged) {
      const next = applyRemoteUpgradeHostVersion(current, state.machine?.hostVersion);
      if (next && next !== current) {
        setEntry(computer.key, next);
        if (next.stage === "succeeded") {
          notifyTerminalOutcome(current, next, tracker.displayName);
          stopTracker(computer.key);
          return;
        }
      }
      // Immediately query the reconnected host so completion or failure shows right away.
      schedulePoll(200);
    }
  });

  tracker.unsubEngine = engine.state.subscribe((state) => {
    if (tracker.disposed) return;
    const match = state.computers.find((item) => item.key === computer.key);
    const onlineNow = Boolean(match?.machine.online);
    const cameBack = !tracker.wasOnlineInEngine && onlineNow;
    tracker.wasOnlineInEngine = onlineNow;
    if (cameBack && conn.store.getState().status !== "online") {
      conn.link.reconnectNow?.(true);
    }
  });

  // Smooth elapsed-time progress creep for legacy hosts & long-wait reconnect hints.
  tracker.tickTimer = setInterval(() => {
    if (tracker.disposed) return;
    const current = getEntry(computer.key);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(computer.key);
      return;
    }
    const now = Date.now();
    if (current.stage === "running" && current.status && current.status.progress === undefined) {
      const next = applyRemoteUpgradeStatus(computer.key, current, current.status, { now });
      if (next.progress !== current.progress) {
        setEntry(computer.key, next);
      }
    } else if (
      current.stage === "reconnecting" &&
      current.disconnectedAt &&
      now - current.disconnectedAt >= RECONNECT_LONG_WAIT_MS &&
      !current.detail
    ) {
      setEntry(computer.key, {
        ...current,
        detail: translateDesktop(getDesktopLocale(), "desktop.fleet.remoteUpgradeReconnectSlow"),
        updatedAt: now,
      });
    }
  }, 1_000);

  schedulePoll();
  return tracker;
}

export async function checkComputerRemoteUpgrade(
  computer: Computer,
  displayName: string,
  currentVersion?: string,
): Promise<RemoteUpgradeEntry> {
  const prev = getEntry(computer.key);
  if (
    prev &&
    prev.stage !== "interactive" &&
    isRemoteUpgradeInFlight(prev.stage)
  ) {
    return prev;
  }
  const checking = beginRemoteUpgradeCheck(computer.key, currentVersion, Date.now(), prev);
  setEntry(computer.key, checking);

  let retained: ReturnType<typeof engine.retainComputer> | undefined;
  try {
    retained = engine.retainComputer(computer, { metadataOnly: true });
    const status = await retained.connection.link.call("machine.upgrade", { action: "check" }, 20_000);
    const current = getEntry(computer.key);
    if (!current) return applyRemoteUpgradeStatus(computer.key, undefined, status, { fromExplicitCheck: true });
    let next = applyRemoteUpgradeStatus(computer.key, current, status, {
      fromExplicitCheck: true,
    });
    if (next.stage === "failed" && !status.latestVersion && !next.error) {
      next = {
        ...next,
        error: translateDesktop(getDesktopLocale(), "desktop.fleet.remoteUpgradeCheckFailed", {
          name: displayName,
        }),
      };
    }
    setEntry(computer.key, next);
    if (isRemoteUpgradeRunning(next.stage)) {
      ensureTracker(computer, displayName);
    }
    return next;
  } catch (error) {
    const locale = getDesktopLocale();
    const rawMsg = error instanceof Error ? error.message : String(error);
    const current = getEntry(computer.key);
    if (/method not found|machine\.upgrade|-32601|host_outdated/i.test(rawMsg)) {
      const unsupported: RemoteUpgradeEntry = {
        computerKey: computer.key,
        stage: "unsupported",
        fromVersion: currentVersion ?? current?.fromVersion,
        progress: 0,
        message: translateDesktop(locale, "desktop.fleet.remoteUpgradeOutdated"),
        updatedAt: Date.now(),
        finishedAt: Date.now(),
      };
      setEntry(computer.key, unsupported);
      return unsupported;
    }
    const failed = applyRemoteUpgradeError(
      computer.key,
      current,
      describeActionError(error, locale),
    );
    setEntry(computer.key, failed);
    return failed;
  } finally {
    retained?.release();
  }
}

export async function startComputerRemoteUpgrade(
  computer: Computer,
  displayName: string,
): Promise<RemoteUpgradeEntry> {
  const prev = getEntry(computer.key);
  if (prev && (prev.stage === "starting" || prev.stage === "running" || prev.stage === "reconnecting")) {
    return prev;
  }
  const force = (prev?.activeTurns ?? prev?.status?.activeTurns ?? 0) > 0;
  const starting = beginRemoteUpgradeStart(computer.key, prev);
  setEntry(computer.key, starting);

  const tracker = ensureTracker(computer, displayName);
  try {
    const started = await tracker.retained.connection.link.call(
      "machine.upgrade",
      { action: "start", force },
      25_000,
    );
    const current = getEntry(computer.key);
    const next = applyRemoteUpgradeStatus(computer.key, current, started, {
      fromStart: true,
    });
    setEntry(computer.key, next);
    if (!isRemoteUpgradeRunning(next.stage)) {
      notifyTerminalOutcome(current, next, displayName);
      stopTracker(computer.key);
    }
    return next;
  } catch (error) {
    const locale = getDesktopLocale();
    const current = getEntry(computer.key);
    const failed = applyRemoteUpgradeError(
      computer.key,
      current,
      describeActionError(error, locale),
    );
    setEntry(computer.key, failed);
    notifyTerminalOutcome(current, failed, displayName);
    stopTracker(computer.key);
    return failed;
  }
}

/**
 * Passively subscribes to host-pushed `machine.upgrade` notifications and checks zero-network
 * `action: "status"` once when connecting to a host that supports `remoteUpgradeProgress`,
 * so upgrades started from another device (e.g. mobile) show live progress automatically.
 */
export function observeRemoteUpgradeOnConnection(
  computer: Computer,
  connection: Connection,
  displayName: string,
): () => void {
  let disposed = false;

  const onPush = (status: MachineUpgradeStatus) => {
    if (disposed) return;
    const prev = getEntry(computer.key);
    if (!prev && status.state !== "running") return;
    const next = applyRemoteUpgradeStatus(computer.key, prev, status);
    setEntry(computer.key, next);
    if (isRemoteUpgradeRunning(next.stage)) {
      ensureTracker(computer, displayName);
    } else {
      notifyTerminalOutcome(prev, next, displayName);
    }
  };

  const unsubPush =
    typeof connection.link.on === "function"
      ? connection.link.on("machine.upgrade", onPush)
      : () => {};

  const machine = connection.store.getState().machine;
  const existing = getEntry(computer.key);
  if (!existing && hasHostFeature(machine, "remoteUpgradeProgress")) {
    void connection.link
      .call("machine.upgrade", { action: "status" }, 8_000)
      .then((status) => {
        if (disposed) return;
        if (status.state === "running") {
          onPush(status);
        }
      })
      .catch(() => {
        // Passive hydration never surfaces errors.
      });
  } else if (existing && isRemoteUpgradeRunning(existing.stage)) {
    const updated = applyRemoteUpgradeHostVersion(existing, machine?.hostVersion);
    if (updated && updated !== existing) {
      setEntry(computer.key, updated);
      if (updated.stage === "succeeded") {
        notifyTerminalOutcome(existing, updated, displayName);
        stopTracker(computer.key);
      }
    }
  }

  return () => {
    disposed = true;
    unsubPush();
  };
}

export function dismissRemoteUpgrade(computerKey: string): void {
  const current = getEntry(computerKey);
  if (!current) return;
  if (current.stage === "running" || current.stage === "starting" || current.stage === "reconnecting") {
    return;
  }
  stopTracker(computerKey);
  setEntry(computerKey, undefined);
}

export function useRemoteUpgrade(computerKey: string): RemoteUpgradeEntry | undefined {
  return useStore(remoteUpgradeStore, (state) => state.entries[computerKey]);
}

export function resetRemoteUpgradeStoreForTests(): void {
  for (const key of [...trackers.keys()]) {
    stopTracker(key);
  }
  remoteUpgradeStore.setState({ entries: {} });
}
