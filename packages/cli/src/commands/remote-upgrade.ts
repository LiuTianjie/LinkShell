import { spawn } from "node:child_process";
import { chmodSync, closeSync, fchmodSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  RpcError,
  type GatewayStatus,
  type MachineUpgradeChannel,
  type MachineUpgradeStatus,
} from "@linkshell/wire";
import { linkshellDir } from "../utils/daemon.js";
import { standaloneBundle } from "../utils/standalone.js";
import { captureUpdateAccount, type UpdateAccount } from "../utils/update-account.js";
import {
  detectPackageManager,
  fetchLatestVersion,
  resolveNpmRegistry,
  runUpgrade,
} from "./upgrade.js";

const REMOTE_UPGRADE_STALE_MS = 10 * 60_000;
const APPCAST_URLS = {
  arm64: "https://linkshell.itool.tech/appcast-arm64.xml",
  x64: "https://linkshell.itool.tech/appcast-x64.xml",
} as const;
const WINDOWS_LATEST_URL = "https://linkshell.itool.tech/windows-latest.json";

export interface RemoteUpgradeRecord {
  state: "running" | "succeeded" | "failed";
  channel: MachineUpgradeChannel;
  fromVersion: string;
  targetVersion?: string;
  startedAt: number;
  finishedAt?: number;
  message?: string;
}

export interface RemoteUpgradeDeps {
  entryPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  standaloneApp?: string | undefined;
  fetchLatest?: (channel: MachineUpgradeChannel) => Promise<string | null>;
  captureAccount?: (home: string, gateway: GatewayStatus) => Promise<UpdateAccount | undefined>;
  spawnUpgrade?: (options: {
    home: string;
    channel: MachineUpgradeChannel;
    standaloneApp?: string;
    entryPath: string;
    logFile: string;
    env?: NodeJS.ProcessEnv;
  }) => void;
  now?: () => number;
}

export function remoteUpgradeRecordPath(home = linkshellDir()): string {
  return join(home, "remote-upgrade.json");
}

/** Standard semver comparison (`a > b` -> 1, `a < b` -> -1, equal -> 0). */
export function compareVersions(a: string, b: string): number {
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

export function detectUpgradeChannel(options?: {
  entryPath?: string;
  platform?: NodeJS.Platform;
  standaloneApp?: string | undefined;
}): { channel: MachineUpgradeChannel; standaloneApp?: string } {
  const plat = options?.platform ?? process.platform;
  const entry = options?.entryPath ?? process.argv[1] ?? "";
  const bundle = options && "standaloneApp" in options ? options.standaloneApp : standaloneBundle(entry);
  if (bundle) {
    return {
      channel: plat === "darwin" ? "standalone-mac" : "standalone-win",
      standaloneApp: bundle,
    };
  }
  if (/\.tsx?$/i.test(entry)) {
    return { channel: "dev" };
  }
  let resolved = entry;
  try {
    if (entry) resolved = realpathSync(entry);
  } catch {}
  if (!resolved) return { channel: "unknown" };
  return { channel: detectPackageManager(resolved) };
}

export function readRemoteUpgradeRecord(home = linkshellDir()): RemoteUpgradeRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(remoteUpgradeRecordPath(home), "utf8")) as Partial<RemoteUpgradeRecord>;
    if (
      (raw.state === "running" || raw.state === "succeeded" || raw.state === "failed") &&
      typeof raw.fromVersion === "string" &&
      typeof raw.startedAt === "number"
    ) {
      return {
        state: raw.state,
        channel: raw.channel ?? "unknown",
        fromVersion: raw.fromVersion,
        ...(typeof raw.targetVersion === "string" ? { targetVersion: raw.targetVersion } : {}),
        startedAt: raw.startedAt,
        ...(typeof raw.finishedAt === "number" ? { finishedAt: raw.finishedAt } : {}),
        ...(typeof raw.message === "string" ? { message: raw.message } : {}),
      };
    }
  } catch {}
  return undefined;
}

export function writeRemoteUpgradeRecord(home: string, record: RemoteUpgradeRecord): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = remoteUpgradeRecordPath(home);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, target);
}

async function fetchLatestForChannel(channel: MachineUpgradeChannel, arch: string = process.arch): Promise<string | null> {
  try {
    if (channel === "standalone-mac") {
      const url = arch === "x64" ? APPCAST_URLS.x64 : APPCAST_URLS.arm64;
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const xml = await res.text();
        const match = /sparkle:shortVersionString="([^"]+)"/.exec(xml) ?? /<sparkle:shortVersionString>([^<]+)<\/sparkle:shortVersionString>/.exec(xml);
        if (match?.[1]?.trim()) return match[1].trim();
      }
    } else if (channel === "standalone-win") {
      const res = await fetch(WINDOWS_LATEST_URL, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const body = (await res.json()) as { version?: unknown };
        if (typeof body.version === "string" && body.version.trim()) return body.version.trim();
      }
    }
  } catch {
    // Fall back to npm registry below.
  }
  return fetchLatestVersion(resolveNpmRegistry());
}

export function remoteUpgradeLogPath(home = linkshellDir()): string {
  return join(home, "remote-upgrade.log");
}

function buildUpgradeChildEnv(home: string, extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Preserve systemd/launchd session vars (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS) from
  // process.env, overlay resolved login-shell env (nvm/pnpm/brew/volta/bun), and prepend the
  // running Node binary's directory so `npm` always matches the active Node 22 toolchain.
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    ...(extraEnv ?? {}),
    LINKSHELL_HOME: home,
    LINKSHELL_REMOTE_UPGRADE: "1",
  };
  const nodeBinDir = dirname(process.execPath);
  const pathParts = [nodeBinDir, extraEnv?.PATH, process.env.PATH]
    .filter((segment): segment is string => Boolean(segment && segment.trim()))
    .flatMap((segment) => segment.split(delimiter))
    .filter(Boolean);
  merged.PATH = [...new Set(pathParts)].join(delimiter);
  return merged;
}

function readLastFailureSummary(logFile: string): string | undefined {
  try {
    const lines = readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      // eslint-disable-next-line no-control-regex -- strips ANSI colour codes from CLI output
      .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim())
      .filter(Boolean);
    const errorLine = [...lines].reverse().find((line) => /✗|error|failed|EACCES|EPERM|denied|could not|timeout/i.test(line));
    return (errorLine ?? lines.at(-1))?.slice(0, 240);
  } catch {
    return undefined;
  }
}

function defaultSpawnUpgrade(options: {
  home: string;
  channel: MachineUpgradeChannel;
  standaloneApp?: string;
  entryPath: string;
  logFile: string;
  env?: NodeJS.ProcessEnv;
}): void {
  mkdirSync(options.home, { recursive: true, mode: 0o700 });
  if (options.channel === "standalone-mac" && options.standaloneApp) {
    const child = spawn(
      "/usr/bin/open",
      ["-n", "-a", options.standaloneApp, "--args", "--dashboard", "--check-updates", "--home", options.home],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    return;
  }
  const fd = openSync(options.logFile, "w", 0o600);
  try {
    fchmodSync(fd, 0o600);
    const child = spawn(
      process.execPath,
      [...process.execArgv, options.entryPath, "upgrade", "--_remote-upgrade"],
      {
        detached: true,
        cwd: options.home,
        env: buildUpgradeChildEnv(options.home, options.env),
        stdio: ["ignore", fd, fd],
      },
    );
    child.unref();
  } finally {
    closeSync(fd);
  }
}

export function channelSupportInfo(channel: MachineUpgradeChannel): {
  supported: boolean;
  mode: "automatic" | "interactive" | "unsupported";
  reason?: string;
} {
  if (channel === "npm" || channel === "pnpm" || channel === "yarn" || channel === "volta" || channel === "bun" || channel === "brew") {
    return { supported: true, mode: "automatic" };
  }
  if (channel === "standalone-mac") {
    return { supported: true, mode: "interactive" };
  }
  if (channel === "standalone-win") {
    return {
      supported: false,
      mode: "unsupported",
      reason: "Windows 桌面安装版需要本机确认安装器（UAC），请在目标电脑的 LinkShell「检查更新」中完成更新。",
    };
  }
  if (channel === "dev") {
    return {
      supported: false,
      mode: "unsupported",
      reason: "目标电脑正以源码开发模式运行，请使用 git pull 更新。",
    };
  }
  return {
    supported: false,
    mode: "unsupported",
    reason: "无法识别目标电脑的安装方式，请在该电脑终端运行 linkshell upgrade。",
  };
}

export async function checkRemoteUpgrade(
  params: {
    home: string;
    currentVersion: string;
    activeTurns: number;
    gateway: GatewayStatus;
  },
  deps: RemoteUpgradeDeps = {},
): Promise<MachineUpgradeStatus> {
  const now = deps.now ?? Date.now;
  const { channel } = detectUpgradeChannel({
    entryPath: deps.entryPath,
    platform: deps.platform,
    ...(deps && "standaloneApp" in deps ? { standaloneApp: deps.standaloneApp } : {}),
  });
  const support = channelSupportInfo(channel);
  const latest = deps.fetchLatest
    ? await deps.fetchLatest(channel)
    : await fetchLatestForChannel(channel, deps.arch);
  const updateAvailable = Boolean(latest && compareVersions(latest, params.currentVersion) > 0);

  let record = readRemoteUpgradeRecord(params.home);
  if (record?.state === "running") {
    if (record.targetVersion && compareVersions(params.currentVersion, record.targetVersion) >= 0) {
      record = {
        ...record,
        state: "succeeded",
        finishedAt: now(),
        message: `已更新至 v${params.currentVersion}，登录态与配对已保留`,
      };
      writeRemoteUpgradeRecord(params.home, record);
    } else if (now() - record.startedAt > REMOTE_UPGRADE_STALE_MS) {
      record = {
        ...record,
        state: "failed",
        finishedAt: now(),
        message: "上次远程更新超时未完成，请检查目标电脑的 upgrade.log 后重试。",
      };
      writeRemoteUpgradeRecord(params.home, record);
    }
  }

  return {
    supported: support.supported,
    mode: support.mode,
    channel,
    currentVersion: params.currentVersion,
    ...(latest ? { latestVersion: latest } : {}),
    updateAvailable,
    activeTurns: params.activeTurns,
    preservesAuth: true,
    state: record?.state ?? "idle",
    ...(record?.startedAt ? { startedAt: record.startedAt } : {}),
    ...(record?.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record?.targetVersion ? { targetVersion: record.targetVersion } : {}),
    ...(record?.message ? { message: record.message } : {}),
    ...(support.reason ? { reason: support.reason } : {}),
  };
}

export async function startRemoteUpgrade(
  params: {
    home: string;
    currentVersion: string;
    activeTurns: number;
    gateway: GatewayStatus;
    force?: boolean;
  },
  deps: RemoteUpgradeDeps = {},
): Promise<MachineUpgradeStatus> {
  const now = deps.now ?? Date.now;
  const status = await checkRemoteUpgrade(params, deps);
  if (!status.supported) {
    throw RpcError.app("not_supported", status.reason ?? "目标电脑暂不支持远程更新");
  }
  if (status.state === "running") {
    return status;
  }
  if (!status.latestVersion) {
    throw RpcError.app("offline", "无法连接更新源获取最新版本号，请检查目标电脑网络后重试。");
  }
  if (!status.updateAvailable) {
    return {
      ...status,
      state: "idle",
      message: `当前已是最新版本 (v${params.currentVersion})`,
    };
  }
  if (params.activeTurns > 0 && !params.force) {
    throw RpcError.app(
      "busy",
      `当前有 ${params.activeTurns} 个正在运行的对话，远程更新会重启 Host 并中断当前回合。请先等待结束或确认强制更新。`,
    );
  }

  // Ironclad auth-safety pre-flight: verify local auth.json matches the online account and is
  // refreshed on disk BEFORE touching any package or stopping the running Host.
  const captureAccount = deps.captureAccount ?? captureUpdateAccount;
  try {
    await captureAccount(params.home, params.gateway);
  } catch (error) {
    throw RpcError.app(
      "invalid_params",
      error instanceof Error ? error.message : "更新已暂停：无法确认当前在线账号的本地登录凭据，未停止原 Host",
    );
  }

  const { standaloneApp } = detectUpgradeChannel({
    entryPath: deps.entryPath,
    platform: deps.platform,
    ...(deps && "standaloneApp" in deps ? { standaloneApp: deps.standaloneApp } : {}),
  });
  const entryPath = deps.entryPath ?? process.argv[1] ?? "";
  const startedAt = now();
  const message =
    status.mode === "interactive"
      ? `已在远端 Mac 打开 LinkShell 更新窗口（v${params.currentVersion} → v${status.latestVersion}），请在该电脑确认安装；登录态与配对将保留。`
      : `正在后台更新至 v${status.latestVersion}（自动保留登录态与配对），完成后将自动重连`;
  const record: RemoteUpgradeRecord = {
    state: "running",
    channel: status.channel,
    fromVersion: params.currentVersion,
    targetVersion: status.latestVersion,
    startedAt,
    message,
  };
  // Only automatic background upgrades hold a "running" lock; interactive Sparkle dialogs on a
  // remote Mac may be dismissed locally without notifying this process.
  if (status.mode === "automatic") {
    writeRemoteUpgradeRecord(params.home, record);
  }

  const spawner = deps.spawnUpgrade ?? defaultSpawnUpgrade;
  try {
    spawner({
      home: resolve(params.home),
      channel: status.channel,
      standaloneApp,
      entryPath,
      logFile: remoteUpgradeLogPath(params.home),
      ...(deps.env ? { env: deps.env } : {}),
    });
  } catch (error) {
    const failed: RemoteUpgradeRecord = {
      ...record,
      state: "failed",
      finishedAt: now(),
      message: `无法启动更新进程：${error instanceof Error ? error.message : String(error)}`,
    };
    if (status.mode === "automatic") {
      writeRemoteUpgradeRecord(params.home, failed);
    }
    throw RpcError.app("internal", failed.message!);
  }

  return {
    ...status,
    state: status.mode === "interactive" ? "idle" : "running",
    ...(status.mode === "automatic" ? { startedAt } : {}),
    targetVersion: status.latestVersion,
    message,
  };
}

/**
 * Executed inside the detached `linkshell upgrade --_remote-upgrade` child process.
 * Installs the new CLI version first (leaving the live host untouched if install fails),
 * then delegates to `upgradeRunningHost` which verifies account/identity preservation.
 */
export async function runDetachedRemoteUpgrade(currentVersion: string): Promise<void> {
  const home = linkshellDir();
  const prior = readRemoteUpgradeRecord(home);
  const startedAt = prior?.startedAt ?? Date.now();
  const channel = prior?.channel ?? detectUpgradeChannel().channel;
  try {
    await runUpgrade(currentVersion);
    if (process.exitCode && process.exitCode !== 0) {
      const detail = readLastFailureSummary(remoteUpgradeLogPath(home));
      writeRemoteUpgradeRecord(home, {
        state: "failed",
        channel,
        fromVersion: currentVersion,
        targetVersion: prior?.targetVersion,
        startedAt,
        finishedAt: Date.now(),
        message: detail
          ? `远程更新失败（原 Host 保持运行）：${detail}`
          : "远程更新未完成，原 Host 保持运行；请查看目标电脑的 remote-upgrade.log。",
      });
      return;
    }
    writeRemoteUpgradeRecord(home, {
      state: "succeeded",
      channel,
      fromVersion: currentVersion,
      targetVersion: prior?.targetVersion,
      startedAt,
      finishedAt: Date.now(),
      message: prior?.targetVersion
        ? `已更新至 v${prior.targetVersion}，登录态与配对已保留`
        : "更新完成，登录态与配对已保留",
    });
  } catch (error) {
    writeRemoteUpgradeRecord(home, {
      state: "failed",
      channel,
      fromVersion: currentVersion,
      targetVersion: prior?.targetVersion,
      startedAt,
      finishedAt: Date.now(),
      message: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  }
}
