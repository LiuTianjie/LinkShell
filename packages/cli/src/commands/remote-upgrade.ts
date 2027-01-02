import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  RpcError,
  type GatewayStatus,
  type MachineUpgradeChannel,
  type MachineUpgradePhase,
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
  type UpgradeManagerSpec,
} from "./upgrade.js";

const REMOTE_UPGRADE_STALE_MS = 10 * 60_000;
const REMOTE_UPGRADE_DEAD_PID_GRACE_MS = 10_000;
const LATEST_CACHE_TTL_MS = 60_000;
const MAX_LOG_TAIL_LINES = 15;
const INSTALL_TIMEOUT_MS = 180_000;

// The same feeds the installed app polls (apps/mac/config/desktop-release.json, windows-update.ts), so the phone
// offers exactly the version this computer's updater would install; npm can be ahead of a platform's desktop build.
const MAC_APPCAST_URLS = (arch: "arm64" | "x64") => [
  `https://downloads.itool.tech/linkshell/appcast-${arch}.xml`,
  `https://liutianjie.github.io/LinkShell/updates/mac/appcast-${arch}.xml`,
];
const WINDOWS_MANIFEST_URL = (arch: "arm64" | "x64") => `https://downloads.itool.tech/linkshell/latest-win-${arch}.json`;

const latestVersionCache = new Map<string, { version: string; fetchedAt: number }>();

const VALID_PHASES = new Set<MachineUpgradePhase>([
  "checking",
  "preparing",
  "installing",
  "verifying_cli",
  "restarting_host",
  "verifying_host",
  "interactive",
  "succeeded",
  "failed",
]);

export interface RemoteUpgradeRecord {
  state: "running" | "succeeded" | "failed";
  channel: MachineUpgradeChannel;
  fromVersion: string;
  targetVersion?: string;
  phase?: MachineUpgradePhase;
  progress?: number;
  pid?: number;
  startedAt: number;
  updatedAt?: number;
  finishedAt?: number;
  message?: string;
  detail?: string;
  logTail?: string[];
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
  }) => number | void;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
}

export function remoteUpgradeRecordPath(home = linkshellDir()): string {
  return join(home, "remote-upgrade.json");
}

export function remoteUpgradeLogPath(home = linkshellDir()): string {
  return join(home, "remote-upgrade.log");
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

export function sanitizeUpgradeLogLine(raw: string): string | undefined {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- strips ANSI escape codes & carriage returns
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex -- strips stray control chars
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[REDACTED]")
    .trim();
  if (!cleaned) return undefined;
  // Drop pure spinner or progress-bar noise without useful words.
  if (/^[\\|/\-⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏█▓▒░=#.·\s]+$/.test(cleaned)) return undefined;
  return cleaned.slice(0, 220);
}

function appendLogTail(existing: readonly string[] | undefined, line: string): string[] {
  const next = existing ? [...existing] : [];
  if (next.at(-1) === line) return next;
  next.push(line);
  return next.length > MAX_LOG_TAIL_LINES ? next.slice(-MAX_LOG_TAIL_LINES) : next;
}

function readSanitizedLines(filePath: string, sinceMs?: number): string[] {
  try {
    if (sinceMs !== undefined) {
      const stat = statSync(filePath);
      if (stat.mtimeMs < sinceMs - 2_000) return [];
    }
    const raw = readFileSync(filePath, "utf8");
    const out: string[] = [];
    for (const part of raw.split(/\r?\n|\r/)) {
      const line = sanitizeUpgradeLogLine(part);
      if (!line) continue;
      if (out.at(-1) !== line) out.push(line);
    }
    return out.slice(-MAX_LOG_TAIL_LINES);
  } catch {
    return [];
  }
}

function readCombinedLogTail(home: string, sinceMs?: number): string[] {
  const primary = readSanitizedLines(remoteUpgradeLogPath(home), sinceMs);
  const worker = readSanitizedLines(join(home, "upgrade.log"), sinceMs);
  const combined: string[] = [];
  for (const line of [...primary, ...worker]) {
    if (combined.at(-1) !== line) combined.push(line);
  }
  return combined.slice(-MAX_LOG_TAIL_LINES);
}

function readLastFailureSummary(home: string, sinceMs?: number): string | undefined {
  const lines = readCombinedLogTail(home, sinceMs);
  if (lines.length === 0) return undefined;
  const errorLine = [...lines]
    .reverse()
    .find((line) => /✗|error|failed|EACCES|EPERM|denied|could not|timeout|ERR!|ENOENT|ETIMEDOUT/i.test(line));
  return (errorLine ?? lines.at(-1))?.slice(0, 240);
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export function readRemoteUpgradeRecord(home = linkshellDir()): RemoteUpgradeRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(remoteUpgradeRecordPath(home), "utf8")) as Partial<RemoteUpgradeRecord>;
    if (
      (raw.state === "running" || raw.state === "succeeded" || raw.state === "failed") &&
      typeof raw.fromVersion === "string" &&
      typeof raw.startedAt === "number"
    ) {
      const phase = typeof raw.phase === "string" && VALID_PHASES.has(raw.phase as MachineUpgradePhase)
        ? (raw.phase as MachineUpgradePhase)
        : undefined;
      const progress =
        typeof raw.progress === "number" && Number.isFinite(raw.progress)
          ? Math.max(0, Math.min(100, Math.round(raw.progress)))
          : undefined;
      const logTail = Array.isArray(raw.logTail)
        ? raw.logTail
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .slice(-MAX_LOG_TAIL_LINES)
        : undefined;
      return {
        state: raw.state,
        channel: raw.channel ?? "unknown",
        fromVersion: raw.fromVersion,
        ...(typeof raw.targetVersion === "string" ? { targetVersion: raw.targetVersion } : {}),
        ...(phase ? { phase } : {}),
        ...(progress !== undefined ? { progress } : {}),
        ...(typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0 ? { pid: raw.pid } : {}),
        startedAt: raw.startedAt,
        ...(typeof raw.updatedAt === "number" ? { updatedAt: raw.updatedAt } : {}),
        ...(typeof raw.finishedAt === "number" ? { finishedAt: raw.finishedAt } : {}),
        ...(typeof raw.message === "string" ? { message: raw.message } : {}),
        ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
        ...(logTail && logTail.length > 0 ? { logTail } : {}),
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
  const feedArch = arch === "x64" ? "x64" : "arm64";
  if (channel === "standalone-mac") {
    for (const url of MAC_APPCAST_URLS(feedArch)) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) continue;
        const xml = await res.text();
        const match = /sparkle:shortVersionString="([^"]+)"/.exec(xml) ?? /<sparkle:shortVersionString>([^<]+)<\/sparkle:shortVersionString>/.exec(xml);
        if (match?.[1]?.trim()) return match[1].trim();
      } catch {
        // Try the next feed.
      }
    }
    return null;
  }
  if (channel === "standalone-win") {
    try {
      const res = await fetch(WINDOWS_MANIFEST_URL(feedArch), { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const body = (await res.json()) as { stable?: { version?: unknown } };
        const version = body.stable?.version;
        if (typeof version === "string" && version.trim()) return version.trim();
      }
    } catch {
      // Unknown rather than a version the Windows updater can't install.
    }
    return null;
  }
  return fetchLatestVersion(resolveNpmRegistry());
}

async function resolveLatestVersion(
  channel: MachineUpgradeChannel,
  deps: RemoteUpgradeDeps,
  options: { cacheOnly?: boolean; allowCache?: boolean; fallback?: string } = {},
): Promise<string | null> {
  const now = (deps.now ?? Date.now)();
  const cacheKey = `${channel}:${deps.arch ?? process.arch}`;
  const cached = latestVersionCache.get(cacheKey);
  const cacheFresh = Boolean(cached && now - cached.fetchedAt < LATEST_CACHE_TTL_MS);

  if (options.cacheOnly) {
    if (cacheFresh && cached) return cached.version;
    return options.fallback ?? cached?.version ?? null;
  }
  if (options.allowCache && cacheFresh && cached && !deps.fetchLatest) {
    return cached.version;
  }
  const fetched = deps.fetchLatest
    ? await deps.fetchLatest(channel)
    : await fetchLatestForChannel(channel, deps.arch);
  if (fetched && !deps.fetchLatest) {
    latestVersionCache.set(cacheKey, { version: fetched, fetchedAt: now });
  }
  return fetched ?? options.fallback ?? null;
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

function defaultSpawnUpgrade(options: {
  home: string;
  channel: MachineUpgradeChannel;
  standaloneApp?: string;
  entryPath: string;
  logFile: string;
  env?: NodeJS.ProcessEnv;
}): number | undefined {
  mkdirSync(options.home, { recursive: true, mode: 0o700 });
  if (options.channel === "standalone-mac" && options.standaloneApp) {
    const child = spawn(
      "/usr/bin/open",
      ["-n", "-a", options.standaloneApp, "--args", "--dashboard", "--check-updates", "--home", options.home],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    return child.pid;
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
    return child.pid;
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

function reconcileRemoteUpgradeRecord(
  home: string,
  currentVersion: string,
  deps: RemoteUpgradeDeps,
): RemoteUpgradeRecord | undefined {
  const now = (deps.now ?? Date.now)();
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  let record = readRemoteUpgradeRecord(home);
  if (!record) return undefined;

  const liveLogTail = readCombinedLogTail(home, record.startedAt);
  const mergedLogTail = liveLogTail.length > 0 ? liveLogTail : record.logTail;
  const latestDetail = liveLogTail.at(-1) ?? record.detail;

  if (record.state === "running") {
    if (record.targetVersion && compareVersions(currentVersion, record.targetVersion) >= 0) {
      record = {
        ...record,
        state: "succeeded",
        phase: "succeeded",
        progress: 100,
        finishedAt: now,
        updatedAt: now,
        message: `已更新至 v${currentVersion}，登录态与配对已保留`,
        ...(mergedLogTail && mergedLogTail.length > 0 ? { logTail: mergedLogTail } : {}),
      };
      writeRemoteUpgradeRecord(home, record);
      return record;
    }

    const lastActivityAt = record.updatedAt ?? record.startedAt;
    if (
      record.pid !== undefined &&
      now - lastActivityAt > REMOTE_UPGRADE_DEAD_PID_GRACE_MS &&
      !isPidAlive(record.pid)
    ) {
      const detail = readLastFailureSummary(home, record.startedAt);
      record = {
        ...record,
        state: "failed",
        phase: "failed",
        finishedAt: now,
        updatedAt: now,
        message: detail
          ? `远程更新进程已意外退出（原 Host 保持运行）：${detail}`
          : "远程更新进程已意外退出，请查看目标电脑的 remote-upgrade.log 后重试。",
        ...(detail ? { detail } : {}),
        ...(mergedLogTail && mergedLogTail.length > 0 ? { logTail: mergedLogTail } : {}),
      };
      writeRemoteUpgradeRecord(home, record);
      return record;
    }

    if (now - record.startedAt > REMOTE_UPGRADE_STALE_MS) {
      const detail = readLastFailureSummary(home, record.startedAt);
      record = {
        ...record,
        state: "failed",
        phase: "failed",
        finishedAt: now,
        updatedAt: now,
        message: detail
          ? `上次远程更新超时未完成：${detail}`
          : "上次远程更新超时未完成，请检查目标电脑的 remote-upgrade.log 后重试。",
        ...(detail ? { detail } : {}),
        ...(mergedLogTail && mergedLogTail.length > 0 ? { logTail: mergedLogTail } : {}),
      };
      writeRemoteUpgradeRecord(home, record);
      return record;
    }

    return {
      ...record,
      ...(latestDetail ? { detail: latestDetail } : {}),
      ...(mergedLogTail && mergedLogTail.length > 0 ? { logTail: mergedLogTail } : {}),
    };
  }

  return {
    ...record,
    ...(latestDetail && !record.detail ? { detail: latestDetail } : {}),
    ...(mergedLogTail && mergedLogTail.length > 0 ? { logTail: mergedLogTail } : {}),
  };
}

function buildStatusResponse(
  params: { currentVersion: string; activeTurns: number },
  channel: MachineUpgradeChannel,
  support: ReturnType<typeof channelSupportInfo>,
  latest: string | null,
  record: RemoteUpgradeRecord | undefined,
): MachineUpgradeStatus {
  const effectiveLatest = latest ?? (record?.state === "running" ? record.targetVersion : undefined);
  const updateAvailable = Boolean(
    effectiveLatest && compareVersions(effectiveLatest, params.currentVersion) > 0,
  );
  return {
    supported: support.supported,
    mode: support.mode,
    channel,
    currentVersion: params.currentVersion,
    ...(effectiveLatest ? { latestVersion: effectiveLatest } : {}),
    updateAvailable,
    activeTurns: params.activeTurns,
    preservesAuth: true,
    state: record?.state ?? "idle",
    ...(record?.phase ? { phase: record.phase } : {}),
    ...(record?.progress !== undefined ? { progress: record.progress } : {}),
    ...(record?.updatedAt ? { updatedAt: record.updatedAt } : {}),
    ...(record?.detail ? { detail: record.detail } : {}),
    ...(record?.logTail && record.logTail.length > 0 ? { logTail: record.logTail } : {}),
    ...(record?.startedAt ? { startedAt: record.startedAt } : {}),
    ...(record?.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record?.targetVersion ? { targetVersion: record.targetVersion } : {}),
    ...(record?.message ? { message: record.message } : {}),
    ...(support.reason ? { reason: support.reason } : {}),
  };
}

/**
 * Zero-network local status inspection (`action: "status"`).
 * Used for high-frequency progress polling and host-side push broadcasts without hitting npm/appcast.
 */
export async function getRemoteUpgradeStatus(
  params: {
    home: string;
    currentVersion: string;
    activeTurns: number;
    gateway: GatewayStatus;
  },
  deps: RemoteUpgradeDeps = {},
): Promise<MachineUpgradeStatus> {
  const { channel } = detectUpgradeChannel({
    entryPath: deps.entryPath,
    platform: deps.platform,
    ...(deps && "standaloneApp" in deps ? { standaloneApp: deps.standaloneApp } : {}),
  });
  const support = channelSupportInfo(channel);
  const record = reconcileRemoteUpgradeRecord(params.home, params.currentVersion, deps);
  const latest = await resolveLatestVersion(channel, deps, {
    cacheOnly: true,
    fallback: record?.targetVersion,
  });
  return buildStatusResponse(params, channel, support, latest, record);
}

export async function checkRemoteUpgrade(
  params: {
    home: string;
    currentVersion: string;
    activeTurns: number;
    gateway: GatewayStatus;
    allowCache?: boolean;
  },
  deps: RemoteUpgradeDeps = {},
): Promise<MachineUpgradeStatus> {
  const { channel } = detectUpgradeChannel({
    entryPath: deps.entryPath,
    platform: deps.platform,
    ...(deps && "standaloneApp" in deps ? { standaloneApp: deps.standaloneApp } : {}),
  });
  const support = channelSupportInfo(channel);
  const record = reconcileRemoteUpgradeRecord(params.home, params.currentVersion, deps);
  // While an upgrade is actively running, avoid stalling progress checks on a slow npm registry lookup.
  const latest =
    record?.state === "running" && record.targetVersion
      ? record.targetVersion
      : await resolveLatestVersion(channel, deps, { allowCache: params.allowCache });
  return buildStatusResponse(params, channel, support, latest, record);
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
  const status = await checkRemoteUpgrade({ ...params, allowCache: true }, deps);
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
      phase: "succeeded",
      progress: 100,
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
    phase: status.mode === "interactive" ? "interactive" : "preparing",
    progress: status.mode === "interactive" ? 50 : 12,
    startedAt,
    updatedAt: startedAt,
    message,
  };
  // Only automatic background upgrades hold a "running" lock; interactive Sparkle dialogs on a
  // remote Mac may be dismissed locally without notifying this process.
  if (status.mode === "automatic") {
    writeRemoteUpgradeRecord(params.home, record);
  }

  const spawner = deps.spawnUpgrade ?? defaultSpawnUpgrade;
  let spawnedPid: number | undefined;
  try {
    const maybePid = spawner({
      home: resolve(params.home),
      channel: status.channel,
      standaloneApp,
      entryPath,
      logFile: remoteUpgradeLogPath(params.home),
      ...(deps.env ? { env: deps.env } : {}),
    });
    if (typeof maybePid === "number" && Number.isSafeInteger(maybePid) && maybePid > 0) {
      spawnedPid = maybePid;
      if (status.mode === "automatic") {
        writeRemoteUpgradeRecord(params.home, { ...record, pid: spawnedPid });
      }
    }
  } catch (error) {
    const failed: RemoteUpgradeRecord = {
      ...record,
      state: "failed",
      phase: "failed",
      finishedAt: now(),
      updatedAt: now(),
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
    phase: record.phase,
    progress: record.progress,
    updatedAt: startedAt,
    ...(status.mode === "automatic" ? { startedAt } : {}),
    targetVersion: status.latestVersion,
    message,
  };
}

function runStreamingPackageInstall(
  spec: UpgradeManagerSpec,
  env: NodeJS.ProcessEnv | undefined,
  onOutputLine: (line: string) => void,
  onHeartbeat: (elapsedMs: number) => void,
): Promise<void> {
  return new Promise<void>((resolveInstall, rejectInstall) => {
    const started = Date.now();
    const child = spawn(spec.command, spec.args, {
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let settled = false;
    let stderrTail = "";
    const buffers = { out: "", err: "" };

    const flushBuffer = (key: "out" | "err", final = false) => {
      const text = buffers[key];
      if (!text) return;
      const parts = text.split(/\r?\n|\r/);
      if (!final) {
        buffers[key] = parts.pop() ?? "";
      } else {
        buffers[key] = "";
      }
      for (const part of parts) {
        const clean = sanitizeUpgradeLogLine(part);
        if (clean) onOutputLine(clean);
      }
    };

    const handleChunk = (key: "out" | "err", chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      process.stderr.write(text);
      if (key === "err") {
        stderrTail = (stderrTail + text).slice(-2048);
      }
      buffers[key] += text;
      flushBuffer(key, false);
    };

    child.stdout?.on("data", (chunk: Buffer) => handleChunk("out", chunk));
    child.stderr?.on("data", (chunk: Buffer) => handleChunk("err", chunk));

    const heartbeat = setInterval(() => {
      onHeartbeat(Date.now() - started);
    }, 1_500);
    heartbeat.unref?.();

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearInterval(heartbeat);
      try { child.kill("SIGTERM"); } catch {}
      rejectInstall(new Error(`${spec.label} 安装超时（超过 ${Math.round(INSTALL_TIMEOUT_MS / 1000)} 秒）`));
    }, INSTALL_TIMEOUT_MS);
    timeout.unref?.();

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(heartbeat);
      flushBuffer("out", true);
      flushBuffer("err", true);
      if (err) rejectInstall(err);
      else resolveInstall();
    };

    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      if (code === 0) {
        finish();
      } else {
        const err = new Error(
          `${spec.command} ${spec.args.join(" ")} exited with ${signal ?? code}`,
        ) as Error & { stderr?: string };
        err.stderr = stderrTail;
        finish(err);
      }
    });
  });
}

/**
 * Executed inside the detached `linkshell upgrade --_remote-upgrade` child process.
 * Installs the new CLI version first (leaving the live host untouched if install fails),
 * streaming real-time progress phases & sanitized log lines to `remote-upgrade.json`,
 * then delegates to `upgradeRunningHost` which verifies account/identity preservation.
 */
export async function runDetachedRemoteUpgrade(currentVersion: string): Promise<void> {
  const home = linkshellDir();
  const prior = readRemoteUpgradeRecord(home);
  const startedAt = prior?.startedAt ?? Date.now();
  const channel = prior?.channel ?? detectUpgradeChannel().channel;
  let record: RemoteUpgradeRecord = {
    state: "running",
    channel,
    fromVersion: currentVersion,
    ...(prior?.targetVersion ? { targetVersion: prior.targetVersion } : {}),
    phase: "preparing",
    progress: Math.max(prior?.progress ?? 12, 15),
    pid: process.pid,
    startedAt,
    updatedAt: Date.now(),
    message: prior?.message ?? "正在准备远程更新…",
    ...(prior?.logTail ? { logTail: prior.logTail } : {}),
  };
  writeRemoteUpgradeRecord(home, record);

  let lastFlushAt = Date.now();
  const persist = (patch: Partial<RemoteUpgradeRecord>, force = false) => {
    const nowMs = Date.now();
    const nextProgress =
      patch.progress !== undefined
        ? Math.max(record.progress ?? 0, Math.min(100, Math.round(patch.progress)))
        : record.progress;
    const nextLogTail =
      patch.detail !== undefined
        ? appendLogTail(record.logTail, patch.detail)
        : patch.logTail ?? record.logTail;
    record = {
      ...record,
      ...patch,
      ...(nextProgress !== undefined ? { progress: nextProgress } : {}),
      ...(nextLogTail && nextLogTail.length > 0 ? { logTail: nextLogTail } : {}),
      pid: process.pid,
      updatedAt: nowMs,
    };
    if (force || nowMs - lastFlushAt >= 400) {
      lastFlushAt = nowMs;
      try {
        writeRemoteUpgradeRecord(home, record);
      } catch {
        // Non-fatal; never abort upgrade on transient status write failure.
      }
    }
  };

  try {
    let installLineCount = 0;
    await runUpgrade(currentVersion, {
      targetVersion: prior?.targetVersion,
      onProgress: (event) => {
        persist(
          {
            phase: event.phase,
            progress: event.progress,
            message: event.message,
            ...(event.detail ? { detail: event.detail } : {}),
          },
          true,
        );
      },
      runInstall: (spec, env) =>
        runStreamingPackageInstall(
          spec,
          env,
          (line) => {
            installLineCount += 1;
            const creep = Math.min(68, 24 + Math.round(Math.log2(installLineCount + 1) * 9));
            persist({
              phase: "installing",
              progress: creep,
              detail: line,
            });
          },
          (elapsedMs) => {
            // Gently advance progress asymptotically toward 66% while package manager downloads silently.
            const seconds = elapsedMs / 1000;
            const creep = Math.min(66, Math.round(24 + 42 * (1 - Math.exp(-seconds / 28))));
            persist({ phase: "installing", progress: creep }, true);
          },
        ),
    });

    if (process.exitCode && process.exitCode !== 0) {
      const detail = readLastFailureSummary(home, startedAt);
      const logTail = readCombinedLogTail(home, startedAt);
      writeRemoteUpgradeRecord(home, {
        ...record,
        state: "failed",
        phase: "failed",
        finishedAt: Date.now(),
        updatedAt: Date.now(),
        ...(detail ? { detail } : {}),
        ...(logTail.length > 0 ? { logTail } : {}),
        message: detail
          ? `远程更新失败（原 Host 保持运行）：${detail}`
          : "远程更新未完成，原 Host 保持运行；请查看目标电脑的 remote-upgrade.log。",
      });
      return;
    }

    const logTail = readCombinedLogTail(home, startedAt);
    writeRemoteUpgradeRecord(home, {
      ...record,
      state: "succeeded",
      phase: "succeeded",
      progress: 100,
      finishedAt: Date.now(),
      updatedAt: Date.now(),
      ...(logTail.length > 0 ? { logTail } : {}),
      message: prior?.targetVersion
        ? `已更新至 v${prior.targetVersion}，登录态与配对已保留`
        : "更新完成，登录态与配对已保留",
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const logTail = readCombinedLogTail(home, startedAt);
    writeRemoteUpgradeRecord(home, {
      ...record,
      state: "failed",
      phase: "failed",
      finishedAt: Date.now(),
      updatedAt: Date.now(),
      detail: sanitizeUpgradeLogLine(errMsg) ?? record.detail,
      ...(logTail.length > 0 ? { logTail } : {}),
      message: errMsg,
    });
    process.exitCode = 1;
  }
}
