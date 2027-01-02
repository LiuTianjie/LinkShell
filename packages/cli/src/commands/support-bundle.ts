import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, release as osRelease } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { inspectProcessInventory, type ProcessInventory } from "@linkshell/host/core";
import * as daemon from "../utils/daemon.js";
import {
  EXCLUDED_SUPPORT_FILES,
  isExcludedSupportFile,
  redactText,
  redactValue,
  type RedactOptions,
} from "../utils/redact.js";
import { standaloneBundle, standaloneVersion } from "../utils/standalone.js";
import { lastTakeoverPath } from "../utils/takeover.js";
import {
  auditPermissions,
  detectProxyEnv,
  inspectHostLog,
  inspectLocalState,
  inspectLogindKillUserProcesses,
  type CheckResult,
} from "./doctor.js";
import {
  hostRuntimeOk,
  readHostConfig,
  resolveHostMode,
  withRunningHost,
  type HostMode,
} from "./host.js";
import { readLastLines } from "./logs.js";
import { getServiceStatus, type ServiceStatusResult } from "./service.js";

const DEFAULT_LOG_TAIL_LINES = 2000;
const TAR_BLOCK_SIZE = 512;

export type InstallChannel = "standalone-mac" | "standalone-windows" | "homebrew" | "npm" | "dev";

export interface SupportBundleManifest {
  schema: 1;
  generatedAt: string;
  platform: NodeJS.Platform;
  arch: string;
  osRelease: string;
  nodeVersion: string;
  cliVersion: string;
  hostVersion?: string;
  desktopVersion?: string;
  installChannel: InstallChannel;
  hostMode: HostMode;
  home: string;
  includedFiles: string[];
  excludedFiles: readonly string[];
}

export interface LiveActivityMetaItem {
  state: string;
  expiresAt: number;
  expired: boolean;
  sequence: number;
  failures: number;
  pendingNotices: number;
}

export interface PushToStartMetaItem {
  platform: string;
  ptsState: string;
  expiresAt: number;
  expired: boolean;
  orphanStrikes: number;
  lastAttemptAt?: number;
  subscribeDeadlineAt?: number;
  backoffUntil?: number;
  failures: number;
}

export interface LiveActivitiesMetaReport {
  registrations: {
    present: boolean;
    count: number;
    activeCount: number;
    endingCount: number;
    expiredCount: number;
    items: LiveActivityMetaItem[];
  };
  pushToStart: {
    present: boolean;
    count: number;
    expiredCount: number;
    stateCounts: Record<string, number>;
    items: PushToStartMetaItem[];
  };
}

export interface DbStatsReport {
  exists: boolean;
  sizeBytes?: number;
  walBytes?: number;
  shmBytes?: number;
  sessionCount?: number;
  eventCount?: number;
  queuedMessageCount?: number;
  quickCheck?: string;
  degraded?: boolean;
  recoveredFromCorruption?: boolean;
  restoredMetadataFromBackup?: boolean;
  source?: "host-rpc" | "offline-sqlite" | "stat-only";
  terminals?: {
    exists: boolean;
    sizeBytes?: number;
    walBytes?: number;
    shmBytes?: number;
    terminalCount?: number;
    recoveredFromCorruption?: boolean;
    degraded?: boolean;
  };
  error?: string;
}

export interface SupportBundlePayload {
  manifest: SupportBundleManifest;
  doctor: {
    ok: boolean;
    checks: CheckResult[];
  };
  hostStatus: Record<string, unknown>;
  serviceStatus: ServiceStatusResult | { available: false; error: string };
  processInventory: ProcessInventory | { available: false; error: string };
  lastTakeover: Record<string, unknown>;
  liveActivitiesMeta: LiveActivitiesMetaReport;
  dbStats: DbStatsReport;
  logs: Record<string, string>;
}

export interface SupportBundleOptions {
  output?: string;
  json?: boolean;
  cliVersion: string;
  home?: string;
  homeDir?: string;
  logLines?: number;
  now?: () => number;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  inspectInventory?: (home: string) => Promise<ProcessInventory>;
  getService?: (home: string) => Promise<ServiceStatusResult>;
  queryHost?: () => Promise<LiveHostProbe | undefined>;
}

export interface LiveHostProbe {
  hostVersion: string;
  hostname?: string;
  agentsCount?: number;
  installedAgents?: Array<{ id: string; version?: string; installed: boolean; problem?: string }>;
  sessionsTotal?: number;
  sessionsActive?: number;
  terminalsCount?: number;
  gatewayStatus?: string;
  gatewayUrl?: string;
  pairedDevicesCount?: number;
  keepAwake?: unknown;
  dbStats?: DbStatsReport;
}

export interface SupportBundleResult {
  outputPath?: string;
  payload: SupportBundlePayload;
  entries: string[];
}

function safeFileSize(filePath: string): number | undefined {
  try {
    return existsSync(filePath) ? statSync(filePath).size : undefined;
  } catch {
    return undefined;
  }
}

export function detectInstallChannel(
  entryScript = process.argv[1] ?? "",
  platform: NodeJS.Platform = process.platform,
): InstallChannel {
  const bundle = standaloneBundle(entryScript);
  if (bundle) {
    return platform === "win32" ? "standalone-windows" : "standalone-mac";
  }
  const normalized = entryScript.replace(/\\/g, "/");
  if (/\/(?:opt\/homebrew|usr\/local\/Cellar|home\/linuxbrew)\b/i.test(normalized)) {
    return "homebrew";
  }
  if (/\/node_modules\/linkshell-cli\//i.test(normalized)) {
    return "npm";
  }
  return "dev";
}

/**
 * Extracts non-secret metadata (counts, states, expiries) from `live-activities*.json` in memory.
 * NEVER exposes tokens, grants, pushToStartTokens, activity IDs, or device identifiers.
 */
export function collectLiveActivitiesMeta(home: string, now = Date.now()): LiveActivitiesMetaReport {
  const regPath = join(home, "live-activities.json");
  const ptsPath = join(home, "live-activities-push-to-start.json");

  const regItems: LiveActivityMetaItem[] = [];
  let regPresent = false;
  if (existsSync(regPath)) {
    regPresent = true;
    try {
      const parsed: unknown = JSON.parse(readFileSync(regPath, "utf8"));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!entry || typeof entry !== "object") continue;
          const row = entry as Record<string, unknown>;
          const expiresAt = typeof row.expiresAt === "number" && Number.isFinite(row.expiresAt) ? row.expiresAt : 0;
          const state = row.state === "ending" ? "ending" : "active";
          const sequence = typeof row.sequence === "number" && Number.isFinite(row.sequence) ? row.sequence : 0;
          const failures = typeof row.failures === "number" && Number.isFinite(row.failures) ? row.failures : 0;
          const pendingNotices = Array.isArray(row.notices) ? row.notices.length : 0;
          regItems.push({
            state,
            expiresAt,
            expired: expiresAt > 0 && expiresAt <= now,
            sequence,
            failures,
            pendingNotices,
          });
        }
      }
    } catch {
      // Malformed file still reports presence without leaking raw contents.
    }
  }

  const ptsItems: PushToStartMetaItem[] = [];
  const stateCounts: Record<string, number> = {};
  let ptsPresent = false;
  if (existsSync(ptsPath)) {
    ptsPresent = true;
    try {
      const parsed: unknown = JSON.parse(readFileSync(ptsPath, "utf8"));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!entry || typeof entry !== "object") continue;
          const row = entry as Record<string, unknown>;
          const expiresAt = typeof row.expiresAt === "number" && Number.isFinite(row.expiresAt) ? row.expiresAt : 0;
          const ptsState =
            row.ptsState === "starting_pending_subscribe" || row.ptsState === "orphan_backoff" || row.ptsState === "idle"
              ? row.ptsState
              : "idle";
          stateCounts[ptsState] = (stateCounts[ptsState] ?? 0) + 1;
          ptsItems.push({
            platform: typeof row.platform === "string" ? row.platform : "unknown",
            ptsState,
            expiresAt,
            expired: expiresAt > 0 && expiresAt <= now,
            orphanStrikes: typeof row.orphanStrikes === "number" && Number.isFinite(row.orphanStrikes) ? row.orphanStrikes : 0,
            ...(typeof row.lastAttemptAt === "number" && Number.isFinite(row.lastAttemptAt)
              ? { lastAttemptAt: row.lastAttemptAt }
              : {}),
            ...(typeof row.subscribeDeadlineAt === "number" && Number.isFinite(row.subscribeDeadlineAt)
              ? { subscribeDeadlineAt: row.subscribeDeadlineAt }
              : {}),
            ...(typeof row.backoffUntil === "number" && Number.isFinite(row.backoffUntil)
              ? { backoffUntil: row.backoffUntil }
              : {}),
            failures: typeof row.failures === "number" && Number.isFinite(row.failures) ? row.failures : 0,
          });
        }
      }
    } catch {
      // Malformed file still reports presence without leaking raw contents.
    }
  }

  return {
    registrations: {
      present: regPresent,
      count: regItems.length,
      activeCount: regItems.filter((item) => item.state === "active" && !item.expired).length,
      endingCount: regItems.filter((item) => item.state === "ending").length,
      expiredCount: regItems.filter((item) => item.expired).length,
      items: regItems,
    },
    pushToStart: {
      present: ptsPresent,
      count: ptsItems.length,
      expiredCount: ptsItems.filter((item) => item.expired).length,
      stateCounts,
      items: ptsItems,
    },
  };
}

/**
 * Inspects `<home>/state.db` (and `<home>/terminals.db`) read-only for sizes, row counts, and `PRAGMA quick_check`.
 * NEVER reads or exports session titles, prompts, paths, or message events.
 * When `skipSqliteOpen` is true (e.g. an older Host is online and owns the file handles), only file
 * sizes are collected via `statSync` so Windows file locks and WAL checkpoints are never disturbed.
 */
export function collectDbStats(home: string, options?: { skipSqliteOpen?: boolean }): DbStatsReport {
  const dbPath = join(home, "state.db");
  const sizeBytes = safeFileSize(dbPath);
  const terminalsDbPath = join(home, "terminals.db");
  const terminalsSize = safeFileSize(terminalsDbPath);
  const terminalsBase =
    terminalsSize !== undefined
      ? {
          exists: true,
          sizeBytes: terminalsSize,
          walBytes: safeFileSize(`${terminalsDbPath}-wal`) ?? 0,
          shmBytes: safeFileSize(`${terminalsDbPath}-shm`) ?? 0,
        }
      : { exists: false };

  if (sizeBytes === undefined && terminalsSize === undefined) {
    return { exists: false };
  }
  if (sizeBytes === undefined) {
    return { exists: false, source: options?.skipSqliteOpen ? "stat-only" : "offline-sqlite", terminals: terminalsBase };
  }
  const walBytes = safeFileSize(`${dbPath}-wal`) ?? 0;
  const shmBytes = safeFileSize(`${dbPath}-shm`) ?? 0;

  if (options?.skipSqliteOpen) {
    return {
      exists: true,
      sizeBytes,
      walBytes,
      shmBytes,
      source: "stat-only",
      terminals: terminalsBase,
    };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA mmap_size = 0;");
    const tables = new Set<string>(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>)
        .map((row) => String(row.name ?? "")),
    );
    const sessionCount = tables.has("sessions")
      ? Number((db.prepare("SELECT COUNT(*) AS count FROM sessions").get() as { count?: unknown } | undefined)?.count ?? 0)
      : 0;
    const eventCount = tables.has("events")
      ? Number((db.prepare("SELECT COUNT(*) AS count FROM events").get() as { count?: unknown } | undefined)?.count ?? 0)
      : 0;
    const queuedMessageCount = tables.has("queued_messages")
      ? Number((db.prepare("SELECT COUNT(*) AS count FROM queued_messages").get() as { count?: unknown } | undefined)?.count ?? 0)
      : 0;
    const quickRows = db.prepare("PRAGMA quick_check(1)").all() as Array<Record<string, unknown>>;
    const firstVal = quickRows[0] ? Object.values(quickRows[0])[0] : undefined;
    const quickCheck = typeof firstVal === "string" ? firstVal : "unknown";

    return {
      exists: true,
      sizeBytes,
      walBytes,
      shmBytes,
      sessionCount,
      eventCount,
      queuedMessageCount,
      quickCheck,
      source: "offline-sqlite",
      terminals: terminalsBase,
    };
  } catch (error) {
    return {
      exists: true,
      sizeBytes,
      walBytes,
      shmBytes,
      source: "offline-sqlite",
      terminals: terminalsBase,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure on read-only inspection.
    }
  }
}

async function defaultQueryHost(): Promise<LiveHostProbe | undefined> {
  if (!hostRuntimeOk()) return undefined;
  return withRunningHost(async (client) => {
    const info = await client.call("machine.info", {});
    const [{ sessions }, terminalsRes, gateway, metrics, rpcDbStats] = await Promise.all([
      client.call("sessions.list", { limit: 200 }).catch(() => ({ sessions: [] })),
      client.call("terminals.list", {}, 3000).catch(() => undefined),
      client.call("gateway.status", {}).catch(() => undefined),
      client.call("machine.metrics", {}, 3000).catch(() => undefined),
      client.call("desktop.dbStats", {}, 5000).catch(() => undefined),
    ]);
    return {
      hostVersion: info.hostVersion,
      hostname: info.hostname,
      agentsCount: info.agents.length,
      installedAgents: info.agents.map((agent) => ({
        id: agent.id,
        version: agent.version,
        installed: agent.installed,
        ...(agent.problem ? { problem: agent.problem } : {}),
      })),
      sessionsTotal: sessions.length,
      sessionsActive: sessions.filter((s) => s.state === "running" || s.state === "waiting").length,
      terminalsCount: terminalsRes?.terminals?.length,
      gatewayStatus: gateway?.status,
      gatewayUrl: gateway?.url,
      pairedDevicesCount: gateway?.devices?.length,
      keepAwake: metrics?.keepAwake,
      ...(rpcDbStats ? { dbStats: { ...rpcDbStats, source: "host-rpc" as const } } : {}),
    };
  }).catch(() => undefined);
}

function readRedactedTail(filePath: string, maxLines: number, redactOpts: RedactOptions): string | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const lines = readLastLines(filePath, maxLines);
    return redactText(lines.join("\n"), redactOpts);
  } catch {
    return undefined;
  }
}

function readRedactedJsonFile(filePath: string, redactOpts: RedactOptions): Record<string, unknown> {
  if (!existsSync(filePath)) return { present: false };
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return redactValue(
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? { present: true, ...(parsed as Record<string, unknown>) }
        : { present: true, value: parsed },
      redactOpts,
    );
  } catch (error) {
    return {
      present: true,
      parseError: redactText(error instanceof Error ? error.message : String(error), redactOpts),
    };
  }
}

/**
 * Creates a standards-compliant POSIX USTAR `.tar.gz` buffer without relying on an external `tar` binary.
 * Enforces the hard exclusion list on every archive entry before writing.
 */
export function buildTarGz(files: ReadonlyArray<{ name: string; content: string | Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const mtimeOctal = Math.floor(Date.now() / 1000).toString(8).padStart(11, "0");

  for (const file of files) {
    const cleanName = file.name.replace(/^\/+/, "").replace(/\\/g, "/");
    if (!cleanName || cleanName.includes("..")) {
      throw new Error(`Invalid support bundle archive path: "${file.name}"`);
    }
    if (isExcludedSupportFile(cleanName)) {
      throw new Error(`Refused to include excluded sensitive file in support bundle: "${cleanName}"`);
    }

    const data = typeof file.content === "string" ? Buffer.from(file.content, "utf8") : file.content;
    const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);

    const nameBytes = Buffer.from(cleanName, "utf8");
    if (nameBytes.length <= 100) {
      nameBytes.copy(header, 0);
    } else {
      const slash = cleanName.lastIndexOf("/");
      const prefix = slash > 0 ? cleanName.slice(0, slash) : "";
      const base = slash > 0 ? cleanName.slice(slash + 1) : cleanName;
      if (Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) {
        throw new Error(`Support bundle archive entry path too long: "${cleanName}"`);
      }
      Buffer.from(base, "utf8").copy(header, 0);
      Buffer.from(prefix, "utf8").copy(header, 345);
    }

    header.write("0000600\0", 100, "ascii"); // mode
    header.write("0000000\0", 108, "ascii"); // uid
    header.write("0000000\0", 116, "ascii"); // gid
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii"); // size
    header.write(`${mtimeOctal}\0`, 136, "ascii"); // mtime
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write("0", 156, "ascii"); // regular file typeflag
    header.write("ustar\0", 257, "ascii"); // ustar magic
    header.write("00", 263, "ascii"); // ustar version

    let checksum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
      checksum += header[i]!;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");

    chunks.push(header);
    if (data.length > 0) {
      chunks.push(data);
      const remainder = data.length % TAR_BLOCK_SIZE;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0));
      }
    }
  }

  // Two 512-byte zero blocks terminate a POSIX tar archive.
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));
  return gzipSync(Buffer.concat(chunks));
}

export async function collectSupportBundle(options: SupportBundleOptions): Promise<SupportBundlePayload> {
  const home = options.home ?? daemon.linkshellDir();
  const homeDir = options.homeDir ?? homedir();
  const redactOpts: RedactOptions = { homeDir };
  const nowMs = (options.now ?? Date.now)();
  const logLines = options.logLines ?? DEFAULT_LOG_TAIL_LINES;

  const hostProbe = await (options.queryHost ?? defaultQueryHost)();

  const serviceStatus: ServiceStatusResult | { available: false; error: string } = await (
    options.getService
      ? options.getService(home)
      : getServiceStatus({ linkshellHome: home })
  )
    .then((status) => redactValue(status, redactOpts))
    .catch((error: unknown) => ({
      available: false as const,
      error: redactText(error instanceof Error ? error.message : String(error), redactOpts),
    }));

  const hostModeInfo = await resolveHostMode(home, {
    getServiceStatus: async () => ("installed" in serviceStatus ? serviceStatus : undefined),
  }).catch(() => ({
    hostMode: (readHostConfig(home).hostMode ?? "app") as HostMode,
    serviceInstalled: false,
    serviceRunning: false,
  }));

  const processInventory: ProcessInventory | { available: false; error: string } = await (
    options.inspectInventory
      ? options.inspectInventory(home)
      : inspectProcessInventory({ home })
  )
    .then((inv) => redactValue(inv, redactOpts))
    .catch((error: unknown) => ({
      available: false as const,
      error: redactText(error instanceof Error ? error.message : String(error), redactOpts),
    }));

  const runDir = join(home, "run");
  const hostSocket = process.platform === "win32" ? "\\\\.\\pipe\\linkshell-host" : join(runDir, "host.sock");
  const doctorChecks: CheckResult[] = [
    {
      name: "Node.js",
      ok: hostRuntimeOk(),
      detail: `v${process.versions.node}`,
    },
    {
      name: "Host",
      ok: Boolean(hostProbe),
      detail: hostProbe ? `running, ${hostProbe.hostVersion}` : "not running",
    },
    ...inspectLocalState({
      home,
      runDir,
      hostSocket,
      hostRunning: Boolean(hostProbe),
    }),
    auditPermissions(home),
  ];

  const hostLogCheck = inspectHostLog(join(home, "host.log"));
  if (hostLogCheck) doctorChecks.push(hostLogCheck);

  const proxyVars = detectProxyEnv();
  if (proxyVars.length > 0) {
    doctorChecks.push({
      name: "Network proxy (info)",
      ok: true,
      detail: `${proxyVars.join(", ")} set`,
    });
  }
  if (process.platform === "linux") {
    const killUserProcs = inspectLogindKillUserProcesses();
    if (killUserProcs !== undefined) {
      doctorChecks.push({
        name: "logind KillUserProcesses",
        ok: true,
        detail: String(killUserProcs),
      });
    }
  }

  const redactedDoctorChecks = redactValue(doctorChecks, redactOpts);
  const hostStatus = redactValue(
    {
      running: Boolean(hostProbe),
      cliVersion: options.cliVersion,
      hostVersion: hostProbe?.hostVersion,
      versionMismatch: Boolean(hostProbe && hostProbe.hostVersion !== options.cliVersion),
      hostMode: hostModeInfo.hostMode,
      serviceInstalled: hostModeInfo.serviceInstalled,
      serviceRunning: hostModeInfo.serviceRunning,
      ...(hostProbe
        ? {
            hostname: hostProbe.hostname,
            agentsCount: hostProbe.agentsCount,
            installedAgents: hostProbe.installedAgents,
            sessions: {
              total: hostProbe.sessionsTotal ?? 0,
              active: hostProbe.sessionsActive ?? 0,
            },
            terminals: hostProbe.terminalsCount,
            gateway: {
              status: hostProbe.gatewayStatus,
              url: hostProbe.gatewayUrl,
              pairedDevicesCount: hostProbe.pairedDevicesCount ?? 0,
            },
            keepAwake: hostProbe.keepAwake,
          }
        : {}),
    },
    redactOpts,
  );

  const lastTakeover = readRedactedJsonFile(lastTakeoverPath(home), redactOpts);
  const liveActivitiesMeta = collectLiveActivitiesMeta(home, nowMs);
  // Prefer Host-owned stats over local RPC while Host is running. On Windows, never open a second
  // SQLite handle against a live legacy Host to avoid file-lock interference with WAL/upgrades.
  const dbStats = redactValue(
    hostProbe?.dbStats ?? collectDbStats(home, { skipSqliteOpen: Boolean(hostProbe) && process.platform === "win32" }),
    redactOpts,
  );

  const logs: Record<string, string> = {};
  const logSpecs: Array<[string, string, boolean]> = [
    ["host.log", join(home, "host.log"), false],
    ["gateway.log", join(home, "gateway.log"), false],
    ["desktop-crash.log", join(home, "desktop-crash.log"), false],
    ["host-crash.json", join(home, "host-crash.json"), true],
    ["upgrade.log", join(home, "upgrade.log"), false],
  ];
  for (const [label, filePath, isJson] of logSpecs) {
    if (!existsSync(filePath)) continue;
    if (isJson) {
      const redactedJson = readRedactedJsonFile(filePath, redactOpts);
      logs[label] = `${JSON.stringify(redactedJson, null, 2)}\n`;
    } else {
      const tail = readRedactedTail(filePath, logLines, redactOpts);
      if (tail !== undefined) {
        logs[label] = tail.endsWith("\n") || tail.length === 0 ? tail : `${tail}\n`;
      }
    }
  }

  const includedFiles = [
    "manifest.json",
    "doctor.json",
    "host-status.json",
    "service-status.json",
    "process-inventory.json",
    "last-takeover.json",
    "live-activities-meta.json",
    "db-stats.json",
    ...Object.keys(logs).map((name) => `logs/${name}`),
  ];

  const manifest: SupportBundleManifest = {
    schema: 1,
    generatedAt: new Date(nowMs).toISOString(),
    platform: process.platform,
    arch: process.arch,
    osRelease: osRelease(),
    nodeVersion: process.version,
    cliVersion: options.cliVersion,
    ...(hostProbe?.hostVersion ? { hostVersion: hostProbe.hostVersion } : {}),
    ...(standaloneVersion() ? { desktopVersion: standaloneVersion() } : {}),
    installChannel: detectInstallChannel(),
    hostMode: hostModeInfo.hostMode,
    home: redactText(home, redactOpts),
    includedFiles,
    excludedFiles: EXCLUDED_SUPPORT_FILES,
  };

  return {
    manifest,
    doctor: {
      ok: redactedDoctorChecks.every((item) => item.ok),
      checks: redactedDoctorChecks,
    },
    hostStatus,
    serviceStatus,
    processInventory,
    lastTakeover,
    liveActivitiesMeta,
    dbStats,
    logs,
  };
}

function defaultOutputFilename(nowMs: number): string {
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
  return `linkshell-support-${stamp}.tar.gz`;
}

export async function runSupportBundle(options: SupportBundleOptions): Promise<SupportBundleResult> {
  const stdout = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const nowMs = (options.now ?? Date.now)();
  const payload = await collectSupportBundle({ ...options, now: () => nowMs });

  const archiveEntries: Array<{ name: string; content: string }> = [
    { name: "manifest.json", content: `${JSON.stringify(payload.manifest, null, 2)}\n` },
    { name: "doctor.json", content: `${JSON.stringify(payload.doctor, null, 2)}\n` },
    { name: "host-status.json", content: `${JSON.stringify(payload.hostStatus, null, 2)}\n` },
    { name: "service-status.json", content: `${JSON.stringify(payload.serviceStatus, null, 2)}\n` },
    { name: "process-inventory.json", content: `${JSON.stringify(payload.processInventory, null, 2)}\n` },
    { name: "last-takeover.json", content: `${JSON.stringify(payload.lastTakeover, null, 2)}\n` },
    { name: "live-activities-meta.json", content: `${JSON.stringify(payload.liveActivitiesMeta, null, 2)}\n` },
    { name: "db-stats.json", content: `${JSON.stringify(payload.dbStats, null, 2)}\n` },
    ...Object.entries(payload.logs).map(([name, content]) => ({
      name: `logs/${name}`,
      content,
    })),
  ];

  if (options.json && !options.output) {
    stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return {
      payload,
      entries: archiveEntries.map((entry) => entry.name),
    };
  }

  const outputPath = resolve(options.output ?? defaultOutputFilename(nowMs));
  mkdirSync(dirname(outputPath), { recursive: true });
  const archive = buildTarGz(archiveEntries);
  writeFileSync(outputPath, archive, { mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(outputPath, 0o600);
    } catch {
      // Best-effort on restricted filesystems.
    }
  }

  if (options.json) {
    stdout(`${JSON.stringify({ outputPath, ...payload }, null, 2)}\n`);
  } else {
    stderr(`  Support bundle written to ${outputPath} (mode 0600, ${archiveEntries.length} redacted files)\n`);
  }

  return {
    outputPath,
    payload,
    entries: archiveEntries.map((entry) => entry.name),
  };
}
