import {
  RPC_INVALID_PARAMS,
  RpcError,
  type MachineUpgradeChannel,
  type MachineUpgradePhase,
  type MachineUpgradeStatus,
} from "@linkshell/wire";
import type { Locale } from "./i18n.js";

export type RemoteUpgradeClientStage =
  | "idle"
  | "checking"
  | "available"
  | "up_to_date"
  | "unsupported"
  | "starting"
  | "running"
  | "reconnecting"
  | "interactive"
  | "succeeded"
  | "failed";

export type RemoteUpgradeStepId =
  | "preparing"
  | "installing"
  | "verifying_cli"
  | "restarting_host"
  | "done";

export interface RemoteUpgradeStepItem {
  id: RemoteUpgradeStepId;
  label: string;
  state: "done" | "active" | "pending" | "failed";
}

export interface RemoteUpgradeEntry {
  computerKey: string;
  stage: RemoteUpgradeClientStage;
  status?: MachineUpgradeStatus;
  channel?: MachineUpgradeChannel;
  mode?: "automatic" | "interactive" | "unsupported";
  fromVersion?: string;
  targetVersion?: string;
  phase?: MachineUpgradePhase;
  /** 0–100 progress estimate, monotonic within an active upgrade run. */
  progress: number;
  activeTurns?: number;
  detail?: string;
  logTail?: string[];
  message?: string;
  error?: string;
  /** Prior failure message shown as context when retrying an available update. */
  priorFailure?: string;
  startedAt?: number;
  updatedAt: number;
  finishedAt?: number;
  disconnectedAt?: number;
  /** True when target host predates `action: "status"` (0.10.180/0.10.181), falling back to `action: "check"`. */
  legacyHost?: boolean;
}

/** Standard semver comparison (`a > b` -> 1, `a < b` -> -1, equal -> 0). */
export function compareSemverVersions(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, "");
    const [core, pre] = clean.split("-", 2);
    const nums = (core ?? "").split(".").map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
    return { nums: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0] as const, pre: pre?.trim() || "" };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i]! !== right.nums[i]!) return left.nums[i]! > right.nums[i]! ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre > right.pre ? 1 : -1;
}

export function isRemoteUpgradeInFlight(stage: RemoteUpgradeClientStage | undefined): boolean {
  return (
    stage === "checking" ||
    stage === "starting" ||
    stage === "running" ||
    stage === "reconnecting" ||
    stage === "interactive"
  );
}

export function isRemoteUpgradeRunning(stage: RemoteUpgradeClientStage | undefined): boolean {
  return stage === "starting" || stage === "running" || stage === "reconnecting" || stage === "interactive";
}

export function isStatusActionUnsupportedError(error: unknown): boolean {
  if (error instanceof RpcError) {
    if (error.code === RPC_INVALID_PARAMS) return true;
    if (error.appCode === "invalid_params" && /action/i.test(error.message)) return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /-32602|参数无效（machine\.upgrade）|invalid_params.*action/i.test(msg);
}

function estimateProgressForPhase(
  phase: MachineUpgradePhase | undefined,
  startedAt: number | undefined,
  now: number,
): number {
  switch (phase) {
    case "checking":
      return 12;
    case "preparing":
      return 15;
    case "installing": {
      const elapsedSec = startedAt ? Math.max(0, (now - startedAt) / 1000) : 0;
      return Math.min(68, Math.round(24 + 44 * (1 - Math.exp(-elapsedSec / 30))));
    }
    case "verifying_cli":
      return 74;
    case "restarting_host":
      return 86;
    case "verifying_host":
      return 94;
    case "interactive":
      return 50;
    case "succeeded":
      return 100;
    case "failed":
      return 100;
    default: {
      // Legacy hosts (0.10.180/0.10.181) don't emit `phase` or `progress`: creep smoothly
      // from 20% to 78% over ~45s so the user sees steady movement instead of a frozen bar.
      const elapsedSec = startedAt ? Math.max(0, (now - startedAt) / 1000) : 0;
      return Math.min(78, Math.round(20 + 58 * (1 - Math.exp(-elapsedSec / 35))));
    }
  }
}

export function beginRemoteUpgradeCheck(
  computerKey: string,
  currentVersion?: string,
  now = Date.now(),
  prev?: RemoteUpgradeEntry,
): RemoteUpgradeEntry {
  return {
    computerKey,
    stage: "checking",
    fromVersion: currentVersion ?? prev?.fromVersion,
    targetVersion: prev?.targetVersion,
    phase: "checking",
    progress: 8,
    startedAt: now,
    updatedAt: now,
    legacyHost: prev?.legacyHost,
  };
}

export function beginRemoteUpgradeStart(
  computerKey: string,
  prev: RemoteUpgradeEntry | undefined,
  now = Date.now(),
): RemoteUpgradeEntry {
  return {
    ...(prev ?? { computerKey, progress: 0, updatedAt: now }),
    computerKey,
    stage: "starting",
    phase: "preparing",
    progress: Math.max(prev?.stage === "starting" || prev?.stage === "running" ? prev.progress : 0, 10),
    error: undefined,
    priorFailure: undefined,
    finishedAt: undefined,
    disconnectedAt: undefined,
    startedAt: now,
    updatedAt: now,
  };
}

export function applyRemoteUpgradeStatus(
  computerKey: string,
  prev: RemoteUpgradeEntry | undefined,
  status: MachineUpgradeStatus,
  options: { now?: number; fromStart?: boolean; fromExplicitCheck?: boolean } = {},
): RemoteUpgradeEntry {
  const now = options.now ?? Date.now();
  const baseStartedAt = status.startedAt ?? prev?.startedAt ?? now;
  const activeTracking = Boolean(
    prev &&
      (prev.stage === "starting" ||
        prev.stage === "running" ||
        prev.stage === "reconnecting" ||
        prev.stage === "interactive"),
  );
  const targetVersion =
    status.state === "running"
      ? (status.targetVersion ?? status.latestVersion ?? prev?.targetVersion)
      : activeTracking
        ? (prev?.targetVersion ?? status.targetVersion ?? status.latestVersion)
        : (status.latestVersion ?? status.targetVersion);
  const fromVersion =
    prev?.fromVersion && activeTracking
      ? prev.fromVersion
      : status.currentVersion;
  const sameRun = Boolean(
    prev &&
      (prev.stage === "starting" || prev.stage === "running" || prev.stage === "reconnecting") &&
      (!prev.targetVersion || !targetVersion || prev.targetVersion === targetVersion),
  );

  // 1. Running automatic upgrade (highest priority so live progress always wins).
  if (status.state === "running") {
    const phase = status.phase ?? (prev?.stage === "reconnecting" ? "restarting_host" : "installing");
    const rawProgress =
      status.progress !== undefined
        ? status.progress
        : estimateProgressForPhase(status.phase, baseStartedAt, now);
    const progress = sameRun ? Math.max(prev!.progress, rawProgress) : rawProgress;
    return {
      computerKey,
      stage: "running",
      status,
      channel: status.channel,
      mode: status.mode,
      fromVersion,
      targetVersion,
      phase,
      progress: Math.min(99, Math.max(10, progress)),
      activeTurns: status.activeTurns,
      detail: status.detail ?? prev?.detail,
      logTail: status.logTail ?? prev?.logTail,
      message: status.message ?? prev?.message,
      startedAt: baseStartedAt,
      updatedAt: status.updatedAt ?? now,
      legacyHost: prev?.legacyHost,
    };
  }

  // 2. Interactive macOS standalone updater launched on the remote Mac.
  if (
    status.mode === "interactive" &&
    (options.fromStart || status.phase === "interactive" || prev?.stage === "interactive") &&
    status.updateAvailable
  ) {
    return {
      computerKey,
      stage: "interactive",
      status,
      channel: status.channel,
      mode: status.mode,
      fromVersion,
      targetVersion,
      phase: "interactive",
      progress: 50,
      activeTurns: status.activeTurns,
      message: status.message ?? prev?.message,
      startedAt: prev?.stage === "interactive" ? prev.startedAt : now,
      updatedAt: now,
      legacyHost: prev?.legacyHost,
    };
  }

  // 3. Reached target version while actively tracking an automatic or interactive upgrade -> succeeded!
  const reachedTarget = Boolean(
    activeTracking &&
      targetVersion &&
      compareSemverVersions(status.currentVersion, targetVersion) >= 0,
  );
  if (
    reachedTarget ||
    (status.state === "succeeded" && (activeTracking || (!options.fromExplicitCheck && !status.updateAvailable)))
  ) {
    return {
      computerKey,
      stage: "succeeded",
      status,
      channel: status.channel,
      mode: status.mode,
      fromVersion,
      targetVersion: reachedTarget ? status.currentVersion : (targetVersion ?? status.currentVersion),
      phase: "succeeded",
      progress: 100,
      activeTurns: status.activeTurns,
      detail: status.detail ?? prev?.detail,
      logTail: status.logTail ?? prev?.logTail,
      message: status.message,
      startedAt: baseStartedAt,
      updatedAt: status.updatedAt ?? now,
      finishedAt: status.finishedAt ?? now,
      legacyHost: prev?.legacyHost,
    };
  }

  // 4. Failed upgrade while actively tracking (or received via push/poll).
  if (status.state === "failed" && !options.fromExplicitCheck) {
    return {
      computerKey,
      stage: "failed",
      status,
      channel: status.channel,
      mode: status.mode,
      fromVersion,
      targetVersion,
      phase: "failed",
      progress: prev?.progress ?? 0,
      activeTurns: status.activeTurns,
      detail: status.detail ?? prev?.detail,
      logTail: status.logTail ?? prev?.logTail,
      error: status.message ?? prev?.error,
      message: status.message,
      startedAt: baseStartedAt,
      updatedAt: status.updatedAt ?? now,
      finishedAt: status.finishedAt ?? now,
      legacyHost: prev?.legacyHost,
    };
  }

  // 5. Explicit check outcomes (unsupported / offline registry / up_to_date / available).
  if (!status.supported) {
    return {
      computerKey,
      stage: "unsupported",
      status,
      channel: status.channel,
      mode: status.mode,
      fromVersion: status.currentVersion,
      targetVersion: status.latestVersion,
      progress: 0,
      activeTurns: status.activeTurns,
      message: status.reason,
      updatedAt: now,
      finishedAt: now,
      legacyHost: prev?.legacyHost,
    };
  }

  if (!status.latestVersion) {
    return {
      computerKey,
      stage: "failed",
      status,
      channel: status.channel,
      mode: status.mode,
      fromVersion: status.currentVersion,
      phase: "failed",
      progress: 0,
      activeTurns: status.activeTurns,
      error: status.message,
      updatedAt: now,
      finishedAt: now,
      legacyHost: prev?.legacyHost,
    };
  }

  if (!status.updateAvailable) {
    return {
      computerKey,
      stage: "up_to_date",
      status,
      channel: status.channel,
      mode: status.mode,
      fromVersion: status.currentVersion,
      targetVersion: status.latestVersion,
      phase: "succeeded",
      progress: 100,
      activeTurns: status.activeTurns,
      message: status.message,
      updatedAt: now,
      finishedAt: now,
      legacyHost: prev?.legacyHost,
    };
  }

  return {
    computerKey,
    stage: "available",
    status,
    channel: status.channel,
    mode: status.mode,
    fromVersion: status.currentVersion,
    targetVersion: status.latestVersion,
    progress: 0,
    activeTurns: status.activeTurns,
    priorFailure: status.state === "failed" ? status.message : undefined,
    logTail: status.state === "failed" ? status.logTail : undefined,
    detail: status.state === "failed" ? status.detail : undefined,
    updatedAt: now,
    legacyHost: prev?.legacyHost,
  };
}

export function applyRemoteUpgradeDisconnect(
  prev: RemoteUpgradeEntry | undefined,
  now = Date.now(),
): RemoteUpgradeEntry | undefined {
  if (!prev) return undefined;
  if (prev.stage !== "running" && prev.stage !== "starting" && prev.stage !== "interactive") {
    return prev;
  }
  return {
    ...prev,
    stage: "reconnecting",
    phase: "restarting_host",
    progress: Math.max(prev.progress, 86),
    disconnectedAt: prev.disconnectedAt ?? now,
    updatedAt: now,
  };
}

export function applyRemoteUpgradeHostVersion(
  prev: RemoteUpgradeEntry | undefined,
  hostVersion: string | undefined,
  now = Date.now(),
): RemoteUpgradeEntry | undefined {
  if (!prev || !hostVersion) return prev;
  if (
    prev.stage !== "running" &&
    prev.stage !== "reconnecting" &&
    prev.stage !== "starting" &&
    prev.stage !== "interactive"
  ) {
    return prev;
  }
  if (prev.targetVersion && compareSemverVersions(hostVersion, prev.targetVersion) >= 0) {
    return {
      ...prev,
      stage: "succeeded",
      phase: "succeeded",
      progress: 100,
      targetVersion: hostVersion,
      updatedAt: now,
      finishedAt: now,
      disconnectedAt: undefined,
    };
  }
  if (prev.stage === "reconnecting") {
    return {
      ...prev,
      stage: prev.mode === "interactive" ? "interactive" : "running",
      phase: prev.mode === "interactive" ? "interactive" : "verifying_host",
      progress: Math.max(prev.progress, prev.mode === "interactive" ? 50 : 92),
      disconnectedAt: undefined,
      updatedAt: now,
    };
  }
  return prev;
}

export function applyRemoteUpgradeError(
  computerKey: string,
  prev: RemoteUpgradeEntry | undefined,
  error: string,
  now = Date.now(),
): RemoteUpgradeEntry {
  return {
    ...(prev ?? { computerKey, progress: 0, updatedAt: now }),
    computerKey,
    stage: "failed",
    phase: "failed",
    error,
    updatedAt: now,
    finishedAt: now,
  };
}

export function remoteUpgradeChannelLabel(
  channel: MachineUpgradeChannel | undefined,
  locale: Locale,
): string {
  switch (channel) {
    case "npm":
      return "npm";
    case "pnpm":
      return "pnpm";
    case "yarn":
      return "Yarn";
    case "volta":
      return "Volta";
    case "bun":
      return "Bun";
    case "brew":
      return "Homebrew";
    case "standalone-mac":
      return locale === "en" ? "Mac App" : locale === "ja" ? "Mac アプリ版" : "Mac 独立版";
    case "standalone-win":
      return locale === "en" ? "Windows App" : locale === "ja" ? "Windows アプリ版" : "Windows 独立版";
    case "dev":
      return locale === "en" ? "Dev Mode" : locale === "ja" ? "開発モード" : "源码开发模式";
    default:
      return locale === "en" ? "CLI" : "CLI";
  }
}

export function remoteUpgradePhaseLabel(
  entry: Pick<RemoteUpgradeEntry, "stage" | "phase" | "channel" | "targetVersion" | "fromVersion">,
  locale: Locale,
): string {
  const target = entry.targetVersion ? `v${entry.targetVersion}` : "";
  const channel = remoteUpgradeChannelLabel(entry.channel, locale);

  if (entry.stage === "checking") {
    return locale === "en"
      ? "Checking for updates…"
      : locale === "ja"
        ? "更新を確認中…"
        : "正在检查新版本…";
  }
  if (entry.stage === "starting") {
    return locale === "en"
      ? "Verifying credentials & starting update…"
      : locale === "ja"
        ? "認証情報を検証して更新を開始中…"
        : "正在校验登录凭据并启动更新…";
  }
  if (entry.stage === "reconnecting") {
    return locale === "en"
      ? "Host restarting, waiting to reconnect…"
      : locale === "ja"
        ? "ホストを再起動中、再接続を待っています…"
        : "正在重启远程主机并等待重连…";
  }
  if (entry.stage === "interactive") {
    return locale === "en"
      ? `Updater opened on remote Mac${target ? ` (${target})` : ""}`
      : locale === "ja"
        ? `対象の Mac で更新ウィンドウを開きました${target ? `（${target}）` : ""}`
        : `已在远端 Mac 打开更新窗口${target ? `（${target}）` : ""}`;
  }
  if (entry.stage === "succeeded") {
    return locale === "en"
      ? `Updated to ${target || "latest"}`
      : locale === "ja"
        ? `${target || "最新バージョン"}に更新完了`
        : `已更新至 ${target || "最新版本"}`;
  }
  if (entry.stage === "up_to_date") {
    const current = entry.fromVersion ? `v${entry.fromVersion}` : "";
    return locale === "en"
      ? `Already up to date${current ? ` (${current})` : ""}`
      : locale === "ja"
        ? `最新バージョンです${current ? `（${current}）` : ""}`
        : `已是最新版本${current ? `（${current}）` : ""}`;
  }
  if (entry.stage === "available") {
    return locale === "en"
      ? `Update available${target ? `: ${target}` : ""}`
      : locale === "ja"
        ? `新しいバージョンあり${target ? `（${target}）` : ""}`
        : `发现新版本${target ? ` ${target}` : ""}`;
  }
  if (entry.stage === "unsupported") {
    return locale === "en"
      ? "Remote update unavailable"
      : locale === "ja"
        ? "リモート更新に未対応"
        : "暂不支持远程自动更新";
  }
  if (entry.stage === "failed") {
    return locale === "en"
      ? "Remote update failed"
      : locale === "ja"
        ? "リモート更新に失敗しました"
        : "远程更新未完成";
  }

  // `stage === "running"`
  switch (entry.phase) {
    case "checking":
    case "preparing":
      return locale === "en"
        ? "Preparing remote update…"
        : locale === "ja"
          ? "リモート更新を準備中…"
          : "正在准备更新环境…";
    case "installing":
      return locale === "en"
        ? `Downloading & installing ${target || "update"} via ${channel}…`
        : locale === "ja"
          ? `${channel} で ${target || "更新"} をダウンロード・インストール中…`
          : `正在通过 ${channel} 下载并安装 ${target || "新版本"}…`;
    case "verifying_cli":
      return locale === "en"
        ? `Verifying installed CLI${target ? ` (${target})` : ""}…`
        : locale === "ja"
          ? `インストール済み CLI${target ? `（${target}）` : ""} を検証中…`
          : `正在校验新版本 CLI${target ? `（${target}）` : ""}…`;
    case "restarting_host":
      return locale === "en"
        ? "Restarting remote host (preserving sign-in)…"
        : locale === "ja"
          ? "リモートホストを再起動中（ログイン状態を保持）…"
          : "正在重启远程 Host（保留登录态与配对）…";
    case "verifying_host":
      return locale === "en"
        ? "Verifying restarted host & gateway…"
        : locale === "ja"
          ? "再起動後のホストとゲートウェイを検証中…"
          : "正在校验新版本 Host 与网关连接…";
    default:
      return locale === "en"
        ? `Updating${target ? ` to ${target}` : ""} in background…`
        : locale === "ja"
          ? `${target ? `${target} へ` : ""}バックグラウンドで更新中…`
          : `正在后台更新${target ? `至 ${target}` : ""}…`;
  }
}

const STEP_ORDER: readonly RemoteUpgradeStepId[] = [
  "preparing",
  "installing",
  "verifying_cli",
  "restarting_host",
  "done",
];

function activeStepIndex(entry: Pick<RemoteUpgradeEntry, "stage" | "phase">): number {
  if (entry.stage === "succeeded") return 5;
  if (entry.stage === "reconnecting") return 3;
  if (entry.stage === "starting" || entry.stage === "checking") return 0;
  switch (entry.phase) {
    case "checking":
    case "preparing":
      return 0;
    case "installing":
      return 1;
    case "verifying_cli":
      return 2;
    case "restarting_host":
    case "verifying_host":
      return 3;
    case "succeeded":
      return 5;
    default:
      return entry.stage === "running" ? 1 : 0;
  }
}

export function remoteUpgradeSteps(
  entry: Pick<RemoteUpgradeEntry, "stage" | "phase">,
  locale: Locale,
): RemoteUpgradeStepItem[] {
  const labels: Record<RemoteUpgradeStepId, string> =
    locale === "en"
      ? {
          preparing: "Prepare",
          installing: "Install",
          verifying_cli: "Verify",
          restarting_host: "Restart",
          done: "Ready",
        }
      : locale === "ja"
        ? {
            preparing: "準備",
            installing: "導入",
            verifying_cli: "検証",
            restarting_host: "再起動",
            done: "完了",
          }
        : {
            preparing: "准备",
            installing: "安装",
            verifying_cli: "校验",
            restarting_host: "重启",
            done: "完成",
          };

  const currentIdx = activeStepIndex(entry);
  const failed = entry.stage === "failed";
  return STEP_ORDER.map((id, idx) => {
    if (entry.stage === "succeeded") {
      return { id, label: labels[id], state: "done" };
    }
    if (idx < currentIdx) {
      return { id, label: labels[id], state: "done" };
    }
    if (idx === currentIdx) {
      return { id, label: labels[id], state: failed ? "failed" : "active" };
    }
    return { id, label: labels[id], state: "pending" };
  });
}

export function formatUpgradeElapsed(
  startedAt: number | undefined,
  now: number,
  locale: Locale,
): string | undefined {
  if (!startedAt || !Number.isFinite(startedAt)) return undefined;
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (totalSeconds < 60) {
    return locale === "en" ? `${totalSeconds}s` : locale === "ja" ? `${totalSeconds}秒` : `${totalSeconds}秒`;
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  const pad = secs < 10 ? `0${secs}` : String(secs);
  return locale === "en" ? `${mins}m ${pad}s` : locale === "ja" ? `${mins}分${pad}秒` : `${mins}分${pad}秒`;
}
