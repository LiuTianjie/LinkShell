import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  applyRemoteUpgradeDisconnect,
  applyRemoteUpgradeError,
  applyRemoteUpgradeHostVersion,
  applyRemoteUpgradeStatus,
  beginRemoteUpgradeCheck,
  beginRemoteUpgradeStart,
  formatActionError,
  hasHostFeature,
  isRemoteUpgradeInFlight,
  isRemoteUpgradeRunning,
  isStatusActionUnsupportedError,
  type ClientStore,
  type HostLink,
  type RemoteUpgradeEntry,
} from "@linkshell/client-core";
import type { MachineUpgradeStatus } from "@linkshell/wire";
import { haptics } from "./haptics";
import { currentLocale, localText } from "./locale-text";
import { showToast } from "./toast";

export interface MobileRemoteUpgradeStoreState {
  entries: Record<string, RemoteUpgradeEntry>;
}

export const mobileRemoteUpgradeStore = createStore<MobileRemoteUpgradeStoreState>(() => ({
  entries: {},
}));

export interface MobileUpgradeTarget {
  computerKey: string;
  displayName: string;
  link: HostLink;
  store: ClientStore;
}

interface ActiveMobileTracker {
  computerKey: string;
  displayName: string;
  link: HostLink;
  store: ClientStore;
  unsubNotification: () => void;
  unsubStore: () => void;
  pollTimer?: ReturnType<typeof setTimeout>;
  tickTimer?: ReturnType<typeof setInterval>;
  polling: boolean;
  disposed: boolean;
}

const trackers = new Map<string, ActiveMobileTracker>();
const STATUS_POLL_MS = 1_500;
const LEGACY_POLL_MS = 4_000;
const INTERACTIVE_POLL_MS = 5_000;
const RECONNECT_LONG_WAIT_MS = 180_000;

function setEntry(computerKey: string, entry: RemoteUpgradeEntry | undefined): void {
  mobileRemoteUpgradeStore.setState((state) => {
    const next = { ...state.entries };
    if (entry) next[computerKey] = entry;
    else delete next[computerKey];
    return { entries: next };
  });
}

function getEntry(computerKey: string): RemoteUpgradeEntry | undefined {
  return mobileRemoteUpgradeStore.getState().entries[computerKey];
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
}

function notifyTerminalOutcome(
  prev: RemoteUpgradeEntry | undefined,
  next: RemoteUpgradeEntry,
  displayName: string,
): void {
  if (next.stage === "succeeded" && prev?.stage !== "succeeded") {
    const version = next.targetVersion ?? next.status?.currentVersion ?? "";
    haptics.success();
    showToast({
      tone: "ok",
      message: localText({
        zh: `${displayName} 已更新至 v${version}，登录态与配对已保留`,
        en: `${displayName} updated to v${version} (sign-in & pairings preserved)`,
        ja: `${displayName} を v${version} に更新しました（ログイン状態とペアリングは保持）`,
      }),
    });
  } else if (
    next.stage === "failed" &&
    prev?.stage !== "failed" &&
    prev &&
    isRemoteUpgradeRunning(prev.stage)
  ) {
    haptics.error();
    showToast({
      tone: "danger",
      message:
        next.error ??
        localText({
          zh: `${displayName} 远程更新失败，原 Host 保持运行`,
          en: `Remote update failed on ${displayName}; existing host kept running`,
          ja: `${displayName} のリモート更新に失敗しました（既存ホストは稼働中）`,
        }),
    });
  }
}

function ensureTracker(target: MobileUpgradeTarget): ActiveMobileTracker {
  const existing = trackers.get(target.computerKey);
  if (existing && !existing.disposed && existing.link === target.link) {
    existing.displayName = target.displayName;
    return existing;
  }
  if (existing) stopTracker(target.computerKey);

  const tracker: ActiveMobileTracker = {
    computerKey: target.computerKey,
    displayName: target.displayName,
    link: target.link,
    store: target.store,
    unsubNotification: () => {},
    unsubStore: () => {},
    polling: false,
    disposed: false,
  };
  trackers.set(target.computerKey, tracker);

  const schedulePoll = (delayMs?: number) => {
    if (tracker.disposed) return;
    if (tracker.pollTimer !== undefined) clearTimeout(tracker.pollTimer);
    const current = getEntry(target.computerKey);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(target.computerKey);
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
    const prev = getEntry(target.computerKey);
    const next = applyRemoteUpgradeStatus(target.computerKey, prev, status);
    setEntry(target.computerKey, next);
    notifyTerminalOutcome(prev, next, tracker.displayName);
    if (!isRemoteUpgradeRunning(next.stage)) {
      stopTracker(target.computerKey);
    }
  };

  const pollOnce = async () => {
    if (tracker.disposed || tracker.polling) return;
    const current = getEntry(target.computerKey);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(target.computerKey);
      return;
    }
    const connState = target.store.getState();
    if (connState.status !== "online") {
      const disconnected = applyRemoteUpgradeDisconnect(current);
      if (disconnected && disconnected !== current) {
        setEntry(target.computerKey, disconnected);
      }
      schedulePoll(STATUS_POLL_MS);
      return;
    }

    const versionChecked = applyRemoteUpgradeHostVersion(current, connState.machine?.hostVersion);
    if (versionChecked && versionChecked !== current) {
      setEntry(target.computerKey, versionChecked);
      if (versionChecked.stage === "succeeded") {
        notifyTerminalOutcome(current, versionChecked, tracker.displayName);
        stopTracker(target.computerKey);
        return;
      }
    }

    tracker.polling = true;
    try {
      const latestEntry = getEntry(target.computerKey);
      if (!latestEntry || !isRemoteUpgradeRunning(latestEntry.stage)) {
        stopTracker(target.computerKey);
        return;
      }
      const supportsStatus =
        !latestEntry.legacyHost &&
        hasHostFeature(connState.machine, "remoteUpgradeProgress");
      const action = supportsStatus ? "status" : "check";
      const status = await target.link.call("machine.upgrade", { action }, 15_000);
      if (tracker.disposed) return;
      applyUpdate(status);
    } catch (error) {
      if (tracker.disposed) return;
      const latestEntry = getEntry(target.computerKey);
      if (!latestEntry || !isRemoteUpgradeRunning(latestEntry.stage)) {
        stopTracker(target.computerKey);
        return;
      }
      if (isStatusActionUnsupportedError(error) && !latestEntry.legacyHost) {
        setEntry(target.computerKey, { ...latestEntry, legacyHost: true });
        schedulePoll(500);
        return;
      }
      if (target.store.getState().status !== "online") {
        const disconnected = applyRemoteUpgradeDisconnect(latestEntry);
        if (disconnected) setEntry(target.computerKey, disconnected);
      }
    } finally {
      tracker.polling = false;
      if (!tracker.disposed) {
        const after = getEntry(target.computerKey);
        if (after && isRemoteUpgradeRunning(after.stage)) {
          schedulePoll();
        } else {
          stopTracker(target.computerKey);
        }
      }
    }
  };

  tracker.unsubNotification = target.link.on("machine.upgrade", (status) => {
    applyUpdate(status);
  });

  let lastStatus = target.store.getState().status;
  let lastVersion = target.store.getState().machine?.hostVersion;
  tracker.unsubStore = target.store.subscribe((state) => {
    if (tracker.disposed) return;
    const current = getEntry(target.computerKey);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(target.computerKey);
      return;
    }
    const statusChanged = state.status !== lastStatus;
    const versionChanged = state.machine?.hostVersion !== lastVersion;
    lastStatus = state.status;
    lastVersion = state.machine?.hostVersion;

    if (state.status !== "online") {
      if (
        statusChanged &&
        (state.status === "reconnecting" ||
          state.status === "connecting" ||
          state.status === "stopped")
      ) {
        const next = applyRemoteUpgradeDisconnect(current);
        if (next && next !== current) setEntry(target.computerKey, next);
      }
      return;
    }

    if (statusChanged || versionChanged) {
      const next = applyRemoteUpgradeHostVersion(current, state.machine?.hostVersion);
      if (next && next !== current) {
        setEntry(target.computerKey, next);
        if (next.stage === "succeeded") {
          notifyTerminalOutcome(current, next, tracker.displayName);
          stopTracker(target.computerKey);
          return;
        }
      }
      schedulePoll(200);
    }
  });

  tracker.tickTimer = setInterval(() => {
    if (tracker.disposed) return;
    const current = getEntry(target.computerKey);
    if (!current || !isRemoteUpgradeRunning(current.stage)) {
      stopTracker(target.computerKey);
      return;
    }
    const now = Date.now();
    if (current.stage === "running" && current.status && current.status.progress === undefined) {
      const next = applyRemoteUpgradeStatus(target.computerKey, current, current.status, { now });
      if (next.progress !== current.progress) {
        setEntry(target.computerKey, next);
      }
    } else if (
      current.stage === "reconnecting" &&
      current.disconnectedAt &&
      now - current.disconnectedAt >= RECONNECT_LONG_WAIT_MS &&
      !current.detail
    ) {
      setEntry(target.computerKey, {
        ...current,
        detail: localText({
          zh: "等待重连时间较长；若长时间未恢复，请在目标电脑运行 linkshell host status 或查看 ~/.linkshell/remote-upgrade.log。",
          en: "Taking longer than usual to reconnect. Check `linkshell host status` or `~/.linkshell/remote-upgrade.log` on that computer if it stays offline.",
          ja: "再接続に時間がかかっています。回復しない場合は本体で linkshell host status または ~/.linkshell/remote-upgrade.log を確認してください。",
        }),
        updatedAt: now,
      });
    }
  }, 1_000);

  schedulePoll();
  return tracker;
}

export async function checkMobileRemoteUpgrade(
  target: MobileUpgradeTarget,
  currentVersion?: string,
): Promise<RemoteUpgradeEntry> {
  const prev = getEntry(target.computerKey);
  if (prev && prev.stage !== "interactive" && isRemoteUpgradeInFlight(prev.stage)) {
    return prev;
  }
  const checking = beginRemoteUpgradeCheck(target.computerKey, currentVersion, Date.now(), prev);
  setEntry(target.computerKey, checking);

  try {
    const status = await target.link.call("machine.upgrade", { action: "check" }, 20_000);
    const current = getEntry(target.computerKey);
    if (!current) {
      return applyRemoteUpgradeStatus(target.computerKey, undefined, status, {
        fromExplicitCheck: true,
      });
    }
    let next = applyRemoteUpgradeStatus(target.computerKey, current, status, {
      fromExplicitCheck: true,
    });
    if (next.stage === "failed" && !status.latestVersion && !next.error) {
      next = {
        ...next,
        error: localText({
          zh: `无法从 ${target.displayName} 连接更新源获取最新版本号，请检查目标电脑网络连接后重试。`,
          en: `Could not reach the update server from ${target.displayName}. Check its network connection and try again.`,
          ja: `${target.displayName} から更新サーバーへ接続できませんでした。ネットワーク接続を確認して再試行してください。`,
        }),
      };
    }
    setEntry(target.computerKey, next);
    if (isRemoteUpgradeRunning(next.stage)) {
      ensureTracker(target);
    }
    return next;
  } catch (error) {
    const current = getEntry(target.computerKey);
    const rawMsg = error instanceof Error ? error.message : String(error);
    if (/method not found|machine\.upgrade|-32601|host_outdated/i.test(rawMsg)) {
      const unsupported: RemoteUpgradeEntry = {
        computerKey: target.computerKey,
        stage: "unsupported",
        fromVersion: currentVersion ?? current?.fromVersion,
        progress: 0,
        message: localText({
          zh: "目标电脑的 LinkShell 版本较旧，暂不支持远程更新，请先在该电脑运行 linkshell upgrade。",
          en: "This computer runs an older LinkShell version that does not support remote updates yet. Run `linkshell upgrade` on it first.",
          ja: "このコンピュータの LinkShell は旧バージョンのためリモート更新に未対応です。先に本体で `linkshell upgrade` を実行してください。",
        }),
        updatedAt: Date.now(),
        finishedAt: Date.now(),
      };
      setEntry(target.computerKey, unsupported);
      return unsupported;
    }
    const failed = applyRemoteUpgradeError(
      target.computerKey,
      current,
      formatActionError(error, currentLocale()),
    );
    setEntry(target.computerKey, failed);
    haptics.error();
    return failed;
  }
}

export async function startMobileRemoteUpgrade(
  target: MobileUpgradeTarget,
): Promise<RemoteUpgradeEntry> {
  const prev = getEntry(target.computerKey);
  if (prev && (prev.stage === "starting" || prev.stage === "running" || prev.stage === "reconnecting")) {
    return prev;
  }
  const force = (prev?.activeTurns ?? prev?.status?.activeTurns ?? 0) > 0;
  const starting = beginRemoteUpgradeStart(target.computerKey, prev);
  setEntry(target.computerKey, starting);
  haptics.selection();

  ensureTracker(target);
  try {
    const started = await target.link.call(
      "machine.upgrade",
      { action: "start", force },
      25_000,
    );
    const current = getEntry(target.computerKey);
    const next = applyRemoteUpgradeStatus(target.computerKey, current, started, {
      fromStart: true,
    });
    setEntry(target.computerKey, next);
    if (!isRemoteUpgradeRunning(next.stage)) {
      notifyTerminalOutcome(current, next, target.displayName);
      stopTracker(target.computerKey);
    } else {
      haptics.success();
    }
    return next;
  } catch (error) {
    const current = getEntry(target.computerKey);
    const failed = applyRemoteUpgradeError(
      target.computerKey,
      current,
      formatActionError(error, currentLocale()),
    );
    setEntry(target.computerKey, failed);
    notifyTerminalOutcome(current, failed, target.displayName);
    stopTracker(target.computerKey);
    return failed;
  }
}

export function observeMobileRemoteUpgrade(target: MobileUpgradeTarget): () => void {
  let disposed = false;

  const onPush = (status: MachineUpgradeStatus) => {
    if (disposed) return;
    const prev = getEntry(target.computerKey);
    if (!prev && status.state !== "running") return;
    const next = applyRemoteUpgradeStatus(target.computerKey, prev, status);
    setEntry(target.computerKey, next);
    if (isRemoteUpgradeRunning(next.stage)) {
      ensureTracker(target);
    } else {
      notifyTerminalOutcome(prev, next, target.displayName);
    }
  };

  const unsubPush = target.link.on("machine.upgrade", onPush);
  const state = target.store.getState();
  const existing = getEntry(target.computerKey);

  if (state.status === "online") {
    if (!existing && hasHostFeature(state.machine, "remoteUpgradeProgress")) {
      void target.link
        .call("machine.upgrade", { action: "status" }, 8_000)
        .then((status) => {
          if (disposed) return;
          if (status.state === "running") {
            onPush(status);
          }
        })
        .catch(() => {});
    } else if (existing && isRemoteUpgradeRunning(existing.stage)) {
      ensureTracker(target);
      const updated = applyRemoteUpgradeHostVersion(existing, state.machine?.hostVersion);
      if (updated && updated !== existing) {
        setEntry(target.computerKey, updated);
        if (updated.stage === "succeeded") {
          notifyTerminalOutcome(existing, updated, target.displayName);
          stopTracker(target.computerKey);
        }
      }
    }
  } else if (existing && isRemoteUpgradeRunning(existing.stage)) {
    ensureTracker(target);
  }

  return () => {
    disposed = true;
    unsubPush();
  };
}

export function dismissMobileRemoteUpgrade(computerKey: string): void {
  const current = getEntry(computerKey);
  if (!current) return;
  if (current.stage === "starting" || current.stage === "running" || current.stage === "reconnecting") {
    return;
  }
  stopTracker(computerKey);
  setEntry(computerKey, undefined);
}

export function useMobileRemoteUpgrade(computerKey: string): RemoteUpgradeEntry | undefined {
  return useStore(mobileRemoteUpgradeStore, (state) => state.entries[computerKey]);
}

export function resetMobileRemoteUpgradeStoreForTests(): void {
  for (const key of [...trackers.keys()]) {
    stopTracker(key);
  }
  mobileRemoteUpgradeStore.setState({ entries: {} });
}
