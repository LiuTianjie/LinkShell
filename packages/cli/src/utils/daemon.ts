import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  promises as fsp,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { homedir, uptime } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { currentBundleStamp, readHostLockPid, resolveHostRunDir } from "./bundle-stamp.js";
import { parsePid } from "./pid.js";

const LINKSHELL_DIR = process.env.LINKSHELL_HOME || join(homedir(), ".linkshell");

// Only launch settings, never the shell's credentials or agent API keys.
const HOST_ENV = [
  "LINKSHELL_GATEWAY",
  "LINKSHELL_DEV_PORT",
  "LINKSHELL_MACHINE_NAME",
  "LINKSHELL_ICE_SERVERS",
  "LINKSHELL_CLAUDE_COMMAND",
  "LINKSHELL_CLAUDE_ADAPTER",
  "LINKSHELL_PUSH_SERVICE_URL",
] as const;
const hostLaunchFile = join(LINKSHELL_DIR, "host-launch.json");
const gatewayLaunchFile = join(LINKSHELL_DIR, "gateway-launch.json");

/** Cold-start window during which an alive host whose socket isn't bound yet reports `"starting"`. */
export const HOST_STARTING_WINDOW_MS = 25_000;

export interface HostLaunchState {
  pid: number;
  startedAt: number;
  version?: string;
}

let cachedCliVersion: string | undefined;
function readCliPackageVersion(): string | undefined {
  if (cachedCliVersion !== undefined) return cachedCliVersion || undefined;
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../../../package.json") as { version?: unknown };
    cachedCliVersion = typeof pkg.version === "string" ? pkg.version : "";
  } catch {
    cachedCliVersion = "";
  }
  return cachedCliVersion || undefined;
}

function hostLaunchStatePath(home = LINKSHELL_DIR): string {
  return join(resolveHostRunDir(home), "host-launch.json");
}

/** Atomically writes `<runDir>/host-launch.json` so Desktop UI can distinguish `"starting"` from `"unreachable"`. */
export function saveHostLaunchState(
  pid: number,
  version: string | undefined = readCliPackageVersion(),
  home = LINKSHELL_DIR,
  startedAt = Date.now(),
): void {
  const runDir = resolveHostRunDir(home);
  ensurePrivateDir(home);
  ensurePrivateDir(runDir);
  const target = hostLaunchStatePath(home);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload: HostLaunchState = { pid, startedAt, ...(version ? { version } : {}) };
  writeFileSync(temporary, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
  tightenFileMode(temporary, 0o600);
  renameSync(temporary, target);
  tightenFileMode(target, 0o600);
}

export function readHostLaunchState(home = LINKSHELL_DIR): HostLaunchState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(hostLaunchStatePath(home), "utf8")) as {
      pid?: unknown;
      startedAt?: unknown;
      version?: unknown;
    };
    if (
      typeof parsed.pid !== "number" ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.startedAt !== "number" ||
      !Number.isFinite(parsed.startedAt)
    ) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      ...(typeof parsed.version === "string" && parsed.version ? { version: parsed.version } : {}),
    };
  } catch {
    return undefined;
  }
}

export function clearHostLaunchState(home = LINKSHELL_DIR, expectedPid?: number): void {
  if (expectedPid !== undefined) {
    const current = readHostLaunchState(home);
    if (!current || current.pid !== expectedPid) return;
  }
  try { unlinkSync(hostLaunchStatePath(home)); } catch {}
}

/**
 * True when `<home>/run/host-launch.json` records a host launched within `HOST_STARTING_WINDOW_MS`
 * whose PID is still alive and verified as a LinkShell host.
 */
export function isHostStarting(
  home = LINKSHELL_DIR,
  options: { now?: number; windowMs?: number; expectedPid?: number | null } = {},
): boolean {
  const state = readHostLaunchState(home);
  if (!state) return false;
  if (options.expectedPid && state.pid !== options.expectedPid) return false;
  const now = options.now ?? Date.now();
  const windowMs = options.windowMs ?? HOST_STARTING_WINDOW_MS;
  const age = now - state.startedAt;
  if (age < 0 || age >= windowMs) return false;
  if (!isProcessAlive(state.pid)) return false;
  return verifyDaemonIdentity("host", state.pid);
}

/** Creates a private state directory (0700) and tightens existing permissions on multi-user POSIX systems. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { chmodSync(dir, 0o700); } catch {}
  }
}

function tightenFileMode(filePath: string, mode = 0o600): void {
  if (process.platform !== "win32") {
    try { chmodSync(filePath, mode); } catch {}
  }
}

export function saveHostLaunch(pid: number, tcpPort?: number): void {
  ensurePrivateDir(LINKSHELL_DIR);
  const env = Object.fromEntries(HOST_ENV.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  if (tcpPort !== undefined) env.LINKSHELL_DEV_PORT = String(tcpPort);
  const bundleStamp = currentBundleStamp(process.env.LINKSHELL_APP_BUNDLE);
  writeFileSync(
    hostLaunchFile,
    `${JSON.stringify({
      pid,
      env,
      executable: process.execPath,
      entry: process.argv[1],
      appBundle: process.env.LINKSHELL_APP_BUNDLE,
      ...(bundleStamp ? { bundleStamp } : {}),
    })}\n`,
    { mode: 0o600 },
  );
  tightenFileMode(hostLaunchFile, 0o600);
}

export function readHostLaunch(pid: number): NodeJS.ProcessEnv {
  try {
    const saved = JSON.parse(readFileSync(hostLaunchFile, "utf8")) as { pid?: number; env?: Record<string, unknown> };
    const env = saved.env;
    if (saved.pid !== pid || !env) return {};
    return Object.fromEntries(HOST_ENV.flatMap((key) => typeof env[key] === "string" ? [[key, env[key]]] : []));
  } catch {
    return {};
  }
}

export function saveGatewayLaunch(pid: number, port: number, host?: string): void {
  ensurePrivateDir(LINKSHELL_DIR);
  writeFileSync(
    gatewayLaunchFile,
    `${JSON.stringify({ pid, port, ...(host ? { host } : {}) })}\n`,
    { mode: 0o600 },
  );
  tightenFileMode(gatewayLaunchFile, 0o600);
}

export function readGatewayLaunch(pid?: number): { pid?: number; port?: number; host?: string } | undefined {
  try {
    const saved = JSON.parse(readFileSync(gatewayLaunchFile, "utf8")) as { pid?: unknown; port?: unknown; host?: unknown };
    if (pid !== undefined && saved.pid !== pid) return undefined;
    return {
      pid: typeof saved.pid === "number" ? saved.pid : undefined,
      port: typeof saved.port === "number" ? saved.port : undefined,
      host: typeof saved.host === "string" && saved.host ? saved.host : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Ownership is recorded by the host itself, and is valid only for that live PID. */
export function readHostOwner(pid: number): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(hostLaunchFile, "utf8")) as { pid?: number; appBundle?: string };
    return saved.pid === pid && typeof saved.appBundle === "string" ? saved.appBundle : undefined;
  } catch { return undefined; }
}

export type ServiceName = "gateway" | "host";

function pidFile(service: ServiceName, home = LINKSHELL_DIR): string {
  return join(home, `${service}.pid`);
}

function logFile(service: ServiceName): string {
  return join(LINKSHELL_DIR, `${service}.log`);
}

/** ~/.linkshell, or LINKSHELL_HOME. */
export function linkshellDir(): string {
  return LINKSHELL_DIR;
}

export function savePid(service: ServiceName, pid: number): void {
  ensurePrivateDir(LINKSHELL_DIR);
  const file = pidFile(service);
  writeFileSync(file, String(pid), { encoding: "utf8", mode: 0o600 });
  tightenFileMode(file, 0o600);
}

/** Parses Linux `/proc/<pid>/cmdline` NUL-delimited argv bytes into a space-joined command string. */
export function parseProcCmdline(raw: Buffer | string): string {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : raw;
  return text
    .split("\0")
    .filter((part) => part.length > 0)
    .join(" ")
    .trim();
}

/**
 * Extracts the single-letter process state from Linux `/proc/<pid>/stat` (e.g. "S", "R", "Z").
 * Uses `lastIndexOf(")")` because the process `comm` field can contain spaces and parentheses.
 */
export function parseProcStatState(raw: string): string | undefined {
  const closeParen = raw.lastIndexOf(")");
  if (closeParen < 0) return undefined;
  const rest = raw.slice(closeParen + 1).trim();
  const state = rest.split(/\s+/)[0];
  return state && state.length === 1 ? state : undefined;
}

function defaultReadProcFile(path: string): Buffer {
  return readFileSync(path);
}

/** Parses PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json` or `wmic` `/VALUE` output. */
export function parseWindowsProcessQuery(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as
        | { CommandLine?: unknown; ExecutablePath?: unknown; Name?: unknown }
        | Array<{ CommandLine?: unknown; ExecutablePath?: unknown; Name?: unknown }>;
      const row = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!row || typeof row !== "object") return undefined;
      const commandLine = typeof row.CommandLine === "string" ? row.CommandLine.trim() : "";
      if (commandLine) return commandLine;
      const executablePath = typeof row.ExecutablePath === "string" ? row.ExecutablePath.trim() : "";
      if (executablePath) return executablePath;
      const name = typeof row.Name === "string" ? row.Name.trim() : "";
      return name || undefined;
    } catch {
      return undefined;
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith("CommandLine=")) {
      const value = line.slice("CommandLine=".length).trim();
      if (value) return value;
    }
  }
  return undefined;
}

function readWindowsProcessCommandLine(pid: number): string | undefined {
  try {
    const stdout = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        // A direct WMI object lookup needs no PowerShell module discovery in a cold user profile.
        `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $p = [wmi]"Win32_Process.Handle='${pid}'"; [Console]::Write([string]$p.CommandLine)`,
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    if (stdout.trim()) return stdout.trim();
  } catch {
    // Fall back to wmic on restricted or older Windows setups.
  }
  try {
    const stdout = execFileSync(
      "wmic",
      ["process", "where", `ProcessId=${pid}`, "get", "CommandLine", "/VALUE"],
      {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return parseWindowsProcessQuery(stdout);
  } catch {
    return undefined;
  }
}

/**
 * Reads a process's full command line without spawning a subprocess on Linux (immune to BusyBox/Alpine `ps`
 * differences and column truncation); uses PowerShell/CIM on Windows and `ps` on macOS/BSD.
 */
export function readProcessCommandLine(
  pid: number,
  options: {
    platform?: NodeJS.Platform;
    readProcFile?: (path: string) => Buffer | string;
    readWindowsProcess?: (pid: number) => string | undefined;
  } = {},
): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return options.readWindowsProcess ? options.readWindowsProcess(pid) : readWindowsProcessCommandLine(pid);
  }

  if (platform === "linux") {
    const readProc = options.readProcFile ?? defaultReadProcFile;
    try {
      const statRaw = readProc(`/proc/${pid}/stat`);
      const state = parseProcStatState(Buffer.isBuffer(statRaw) ? statRaw.toString("utf8") : statRaw);
      // Zombies (Z) and dead processes (X) still answer kill(pid, 0) but are no longer running.
      if (state === "Z" || state === "X") return undefined;
    } catch {
      // Fall through to cmdline check; if procfs isn't mounted, fall back to ps below.
    }
    try {
      const cmdline = parseProcCmdline(readProc(`/proc/${pid}/cmdline`));
      return cmdline || undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" && !options.readProcFile && existsSync("/proc/self")) {
        return undefined;
      }
      if (options.readProcFile) return undefined;
    }
  }

  try {
    const stdout = execFileSync("ps", ["-p", String(pid), "-ww", "-o", "command="], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function matchesServiceProcess(service: ServiceName, commandLine: string, savedEntry?: string): boolean {
  const cmd = commandLine.trim();
  if (!cmd) return false;
  if (savedEntry && cmd.includes(savedEntry)) return true;
  const lower = cmd.toLowerCase();
  if (service === "host") {
    return cmd.includes("--_foreground-host") || (lower.includes("linkshell") && /\bhost\b/.test(lower));
  }
  return cmd.includes("--_foreground-gw") || (lower.includes("linkshell") && /\bgateway\b/.test(lower));
}

function readSavedHostEntry(pid: number, home = LINKSHELL_DIR): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(join(home, "host-launch.json"), "utf8")) as { pid?: unknown; entry?: unknown };
    return saved.pid === pid && typeof saved.entry === "string" && saved.entry ? saved.entry : undefined;
  } catch {
    return undefined;
  }
}

export function verifyDaemonIdentity(
  service: ServiceName,
  pid: number,
  options: {
    platform?: NodeJS.Platform;
    readProcFile?: (path: string) => Buffer | string;
    readWindowsProcess?: (pid: number) => string | undefined;
    savedEntry?: string;
    home?: string;
  } = {},
): boolean {
  const cmdline = readProcessCommandLine(pid, options);
  if (!cmdline) return false;
  const savedEntry = options.savedEntry ?? (service === "host" ? readSavedHostEntry(pid, options.home) : undefined);
  return matchesServiceProcess(service, cmdline, savedEntry);
}

/**
 * Stricter than `isPidAlive`, for a daemon this user started: one that can't be signalled (EPERM)
 * is someone else's process under a reused pid, and a Linux zombie no longer runs.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const state = parseProcStatState(readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (state === "Z" || state === "X") return false;
    } catch {
      // Ignore transient proc read errors.
    }
  }
  return true;
}

export function readPid(service: ServiceName, home = LINKSHELL_DIR): number | null {
  try {
    const file = pidFile(service, home);
    if (!existsSync(file)) return null;
    const pid = parsePid(readFileSync(file, "utf8"));
    if (pid === null) return null;
    // Written before the computer last started (a logoff or power cut left it): whatever runs under
    // that pid now is some other process, and believing it would keep the host from being started.
    if (statSync(file).mtimeMs < Date.now() - uptime() * 1000 - 60_000) {
      removePid(service, pid, home);
      return null;
    }
    if (!isProcessAlive(pid)) {
      removePid(service, pid, home);
      return null;
    }
    if (process.platform === "win32") {
      const command = readProcessCommandLine(pid);
      // An unavailable process query is not proof of PID reuse. Refuse to act on an
      // unverified PID, but keep the living daemon's records for the next check.
      if (!command) return null;
      if (!matchesServiceProcess(service, command, service === "host" ? readSavedHostEntry(pid, home) : undefined)) {
        removePid(service, pid, home);
        return null;
      }
    } else if (!verifyDaemonIdentity(service, pid, { home })) {
      removePid(service, pid, home);
      return null;
    }
    return pid;
  } catch {
    return null;
  }
}

function readJsonPid(filePath: string): number | undefined {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Removes daemon PID/launch files. When `expectedPid` is provided, each artifact is unlinked ONLY
 * if its recorded owner PID matches `expectedPid`, preventing a dying old Host from deleting a
 * newly spawned replacement Host's live PID/launch/lock/socket files.
 */
export function removePid(service: ServiceName, expectedPid?: number, home = LINKSHELL_DIR): void {
  const file = pidFile(service, home);
  if (expectedPid === undefined) {
    try { unlinkSync(file); } catch {}
  } else {
    try {
      const current = parsePid(readFileSync(file, "utf8"));
      if (current === expectedPid) unlinkSync(file);
    } catch {}
  }
  const launchFile = join(home, `${service}-launch.json`);
  if (service === "host") {
    if (expectedPid === undefined || readJsonPid(launchFile) === expectedPid) {
      try { unlinkSync(launchFile); } catch {}
    }
    clearHostLaunchState(home, expectedPid);
  }
  if (service === "gateway") {
    if (expectedPid === undefined || readJsonPid(launchFile) === expectedPid) {
      try { unlinkSync(launchFile); } catch {}
    }
  }
}

export function cleanupForcedArtifacts(service: ServiceName, expectedPid?: number, home = LINKSHELL_DIR): void {
  removePid(service, expectedPid, home);
  if (service === "host") {
    const runDir = resolveHostRunDir(home);
    if (expectedPid !== undefined) {
      const lockOwner = readHostLockPid(home);
      // Preserve host.lock and host.sock whenever a different live LinkShell Host already owns them.
      if (
        lockOwner !== null &&
        lockOwner !== expectedPid &&
        isProcessAlive(lockOwner) &&
        verifyDaemonIdentity("host", lockOwner, { home })
      ) {
        return;
      }
    }
    try { unlinkSync(join(runDir, "host.lock")); } catch {}
    if (process.platform !== "win32") {
      try { unlinkSync(join(runDir, "host.sock")); } catch {}
    }
  }
}

/** Estimates daemon uptime in seconds from the PID/launch file mtime (or /proc on Linux). */
export function readDaemonUptimeSeconds(service: ServiceName, pid?: number | null): number | undefined {
  if (process.platform === "linux" && pid && pid > 0) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen > 0) {
        const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
        // Field 22 in /proc/pid/stat is starttime in clock ticks; index 19 after comm+state.
        const startTicks = Number(fields[19]);
        const sysUptimeSec = Number(readFileSync("/proc/uptime", "utf8").trim().split(/\s+/)[0]);
        // Standard Linux USER_HZ is 100.
        if (Number.isFinite(startTicks) && Number.isFinite(sysUptimeSec) && startTicks > 0) {
          const seconds = Math.floor(sysUptimeSec - startTicks / 100);
          if (seconds >= 0) return seconds;
        }
      }
    } catch {
      // Fall back to pid file mtime.
    }
  }
  for (const candidate of [pidFile(service), service === "host" ? hostLaunchFile : gatewayLaunchFile]) {
    try {
      if (existsSync(candidate)) {
        const seconds = Math.floor((Date.now() - statSync(candidate).mtimeMs) / 1000);
        if (seconds >= 0) return seconds;
      }
    } catch {}
  }
  return undefined;
}

export function getLogFile(service: ServiceName): string {
  return logFile(service);
}

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_LOG_FILES = 3;

function shiftRotatedLogs(log: string, maxFiles: number): void {
  const keep = Math.max(1, Math.floor(maxFiles));
  for (let i = keep - 1; i >= 1; i -= 1) {
    const src = `${log}.${i}`;
    const dst = `${log}.${i + 1}`;
    try {
      if (existsSync(src)) renameSync(src, dst);
    } catch {}
  }
}

/**
 * Keeps a log from growing forever: shifts `<log>.1..N` and moves a full log to `<log>.1`.
 * Used on daemon start before opening the file.
 */
export function rotateLog(log: string, maxBytes = MAX_LOG_BYTES, maxFiles = MAX_LOG_FILES): void {
  try {
    if (statSync(log).size > maxBytes) {
      shiftRotatedLogs(log, maxFiles);
      renameSync(log, `${log}.1`);
      tightenFileMode(`${log}.1`, 0o600);
    }
  } catch {
    // No log yet.
  }
}

/**
 * Copy-and-truncate rotation safe for long-running foreground/systemd daemons whose stdout/stderr
 * already hold an O_APPEND descriptor to the log file.
 */
export function copyTruncateLog(log: string, maxBytes = MAX_LOG_BYTES, maxFiles = MAX_LOG_FILES): boolean {
  try {
    if (statSync(log).size <= maxBytes) return false;
    shiftRotatedLogs(log, maxFiles);
    copyFileSync(log, `${log}.1`);
    tightenFileMode(`${log}.1`, 0o600);
    truncateSync(log, 0);
    return true;
  } catch {
    return false;
  }
}

async function shiftRotatedLogsAsync(log: string, maxFiles: number): Promise<void> {
  const keep = Math.max(1, Math.floor(maxFiles));
  for (let i = keep - 1; i >= 1; i -= 1) {
    const src = `${log}.${i}`;
    const dst = `${log}.${i + 1}`;
    try {
      await fsp.rename(src, dst);
    } catch {
      // Missing generation or race; best effort.
    }
  }
}

/**
 * Non-blocking copy-and-truncate rotation safe for long-running foreground/systemd daemons whose
 * stdout/stderr already hold an O_APPEND descriptor. Runs file I/O on the libuv threadpool so large
 * logs never stall the event loop, and bounds runaway logs to the trailing `maxBytes` window.
 */
export async function copyTruncateLogAsync(
  log: string,
  maxBytes = MAX_LOG_BYTES,
  maxFiles = MAX_LOG_FILES,
): Promise<boolean> {
  const tempArchive = `${log}.1.${process.pid}.tmp`;
  try {
    const info = await fsp.stat(log);
    if (info.size <= maxBytes) return false;
    const boundedMax = Math.max(1, maxBytes);
    if (info.size > boundedMax * 4) {
      // Bound runaway log copies to the trailing `maxBytes` slice instead of duplicating huge files.
      const handle = await fsp.open(log, "r");
      try {
        const buf = Buffer.allocUnsafe(boundedMax);
        const startOffset = Math.max(0, info.size - boundedMax);
        const { bytesRead } = await handle.read(buf, 0, boundedMax, startOffset);
        await fsp.writeFile(tempArchive, buf.subarray(0, bytesRead), { mode: 0o600 });
      } finally {
        await handle.close();
      }
    } else {
      await fsp.copyFile(log, tempArchive);
    }
    if (process.platform !== "win32") {
      try { await fsp.chmod(tempArchive, 0o600); } catch {}
    }
    await shiftRotatedLogsAsync(log, maxFiles);
    await fsp.rename(tempArchive, `${log}.1`);
    await fsp.truncate(log, 0);
    return true;
  } catch {
    try { await fsp.unlink(tempArchive); } catch {}
    return false;
  }
}

/** Periodically caps log growth for 24/7 foreground and systemd-supervised daemons without blocking the event loop. */
export function startPeriodicLogRotation(
  log: string,
  options: { maxBytes?: number; maxFiles?: number; intervalMs?: number } = {},
): () => void {
  const maxBytes = options.maxBytes ?? MAX_LOG_BYTES;
  const maxFiles = options.maxFiles ?? MAX_LOG_FILES;
  const intervalMs = options.intervalMs ?? 5 * 60_000;
  let stopped = false;
  let rotating = false;
  const run = () => {
    if (stopped || rotating) return;
    rotating = true;
    void copyTruncateLogAsync(log, maxBytes, maxFiles).finally(() => {
      rotating = false;
    });
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

export function spawnDaemon(
  service: ServiceName,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  /**
   * `loginShellEnv`: the login shell's environment, being read by the caller. The daemon starts at once and takes it
   * on stdin when it is ready, instead of running the shell itself; stdin ends without it when it could not be read.
   * Never on disk or in argv: it carries the user's API keys.
   */
  options: { version?: string; loginShellEnv?: Promise<NodeJS.ProcessEnv | undefined> } = {},
): number {
  ensurePrivateDir(LINKSHELL_DIR);
  const log = logFile(service);
  rotateLog(log);
  const out = openSync(log, "a", 0o600);
  const err = openSync(log, "a", 0o600);
  if (process.platform !== "win32") {
    try { fchmodSync(out, 0o600); } catch {}
  }
  try {
    const entryScript = process.argv[1]!;

    const child = spawn(
      process.execPath,
      [...process.execArgv, entryScript, ...args],
      {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", out, err],
        // The launching terminal's environment is the most faithful one agents can get.
        // Always stamp LINKSHELL_HOME so process-inventory can scope every spawned daemon precisely.
        env: {
          ...env,
          LINKSHELL_HOME: env.LINKSHELL_HOME || LINKSHELL_DIR,
          LINKSHELL_ENV_FROM_TERMINAL: env.LINKSHELL_APP_BUNDLE ? "0" : "1",
          ...(options.loginShellEnv ? { LINKSHELL_ENV_FROM_STDIN: "1" } : {}),
        },
        ...(options.loginShellEnv ? { stdio: ["pipe", out, err] as ["pipe", number, number] } : {}),
      },
    );
    if (options.loginShellEnv && child.stdin) {
      const stdin = child.stdin;
      stdin.on("error", () => { /* The daemon exited first: it reads its own. */ });
      void options.loginShellEnv.then(
        (resolved) => { stdin.end(resolved ? JSON.stringify(resolved) : undefined); },
        () => { stdin.end(); },
      );
    }

    child.unref();
    const pid = child.pid!;
    // Recorded for older clients until the host records itself under its lock. Never over a live host's pid: a
    // spawn that loses the race exits at once, and would leave the file naming a dead process.
    if (service !== "host" || !readPid(service)) savePid(service, pid);
    if (service === "host") {
      try {
        saveHostLaunchState(pid, options.version, LINKSHELL_DIR);
      } catch {
        // Non-fatal: cold-start indicator is advisory.
      }
    }
    return pid;
  } finally {
    try { closeSync(out); } catch {}
    try { closeSync(err); } catch {}
  }
}

export function stopDaemon(service: ServiceName): boolean {
  const pid = readPid(service);
  if (!pid) return false;
  if (!verifyDaemonIdentity(service, pid)) {
    removePid(service, pid);
    return false;
  }
  try {
    process.kill(pid, "SIGTERM");
    removePid(service, pid);
    return true;
  } catch {
    removePid(service, pid);
    return false;
  }
}

async function waitForProcessExit(pid: number, deadlineMs: number): Promise<boolean> {
  for (;;) {
    if (!isProcessAlive(pid)) return true;
    if (Date.now() >= deadlineMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Stops a daemon and waits for the process itself to exit.
 * Verifies process identity before signaling; escalates to SIGKILL and cleans stale artifacts if
 * the daemon ignores SIGTERM past the graceful timeout (unless `forceKill: false`).
 */
export async function stopDaemonAndWait(
  service: ServiceName,
  timeoutMs = 30_000,
  expectedPid?: number,
  options: { forceKill?: boolean } = {},
): Promise<boolean> {
  const pid = expectedPid ?? readPid(service);
  if (!pid) return false;
  if (!verifyDaemonIdentity(service, pid)) {
    // Never signal an unrelated process if a PID was recycled.
    removePid(service, pid);
    return false;
  }

  if (process.platform === "win32" && service === "host") {
    const { connectHost, hostPaths } = await import("@linkshell/host/core");
    const client = await connectHost(hostPaths(LINKSHELL_DIR).hostSocket);
    try { await client.call("desktop.shutdown", { pid }, 5000); }
    finally { client.close(); }
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        removePid(service, pid);
        return true;
      }
      throw error;
    }
  }

  if (await waitForProcessExit(pid, Date.now() + timeoutMs)) {
    removePid(service, pid);
    return true;
  }

  if (options.forceKill === false || process.platform === "win32") {
    throw new Error(`LinkShell ${service} did not stop within ${timeoutMs / 1000}s; see ${getLogFile(service)}`);
  }

  // Graceful shutdown hung: escalate to SIGKILL and sweep stale PID/lock artifacts owned by this PID.
  if (service === "host") {
    appendHostDiagnosticLog(
      LINKSHELL_DIR,
      `[cli] host pid ${pid} did not exit within ${timeoutMs}ms after SIGTERM; escalating to SIGKILL`,
    );
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }

  if (await waitForProcessExit(pid, Date.now() + 3_000)) {
    cleanupForcedArtifacts(service, pid);
    return true;
  }

  throw new Error(`LinkShell ${service} did not stop within ${timeoutMs / 1000}s even after SIGKILL; see ${getLogFile(service)}`);
}

/**
 * Best-effort timestamped diagnostic append to `<home>/host.log`.
 * Never throws, so watchdog/takeover/watcher diagnostics can never disrupt host lifecycle.
 */
export function appendHostDiagnosticLog(home: string, message: string): void {
  try {
    ensurePrivateDir(home);
    const file = join(home, "host.log");
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`, { encoding: "utf8", mode: 0o600 });
    tightenFileMode(file, 0o600);
  } catch {
    // Best-effort diagnostics only.
  }
}

/**
 * Best-effort lookup for a fresh macOS `.ips` native crash report (`node-*.ips` / `LinkShell*.ips`)
 * created around the time a Host process disappeared silently (e.g. SIGBUS / SIGSEGV / AMFI SIGKILL).
 */
export function findRecentMacCrashReport(options: {
  sinceMs?: number;
  reportsDir?: string;
  nowMs?: number;
  platform?: NodeJS.Platform;
} = {}): { file: string; summary?: string } | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const dir = options.reportsDir ?? join(homedir(), "Library", "Logs", "DiagnosticReports");
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs = nowMs - (options.sinceMs ?? 90_000);
  try {
    if (!existsSync(dir)) return undefined;
    let newest: { name: string; full: string; mtimeMs: number } | undefined;
    for (const name of readdirSync(dir)) {
      if (!/^(?:node|LinkShell).*\.ips$/i.test(name)) continue;
      const full = join(dir, name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs < cutoffMs) continue;
      if (!newest || mtimeMs > newest.mtimeMs) {
        newest = { name, full, mtimeMs };
      }
    }
    if (!newest) return undefined;
    let summary: string | undefined;
    try {
      const fd = openSync(newest.full, "r");
      try {
        const buf = Buffer.alloc(16_384);
        const bytesRead = readSync(fd, buf, 0, buf.length, 0);
        const snippet = buf.subarray(0, bytesRead).toString("utf8");
        const sig = /"signal"\s*:\s*"([^"]{1,64})"/.exec(snippet)?.[1];
        const indicator = /"indicator"\s*:\s*"([^"]{1,120})"/.exec(snippet)?.[1];
        const excType = /"exception"\s*:\s*\{[^}]{0,400}"type"\s*:\s*"([^"]{1,64})"/.exec(snippet)?.[1];
        const parts = [sig, excType, indicator].filter((v, i, arr): v is string => Boolean(v) && arr.indexOf(v) === i);
        if (parts.length > 0) summary = parts.join(" / ");
      } finally {
        try { closeSync(fd); } catch {}
      }
    } catch {
      // Filename alone is still useful.
    }
    return { file: newest.name, ...(summary ? { summary } : {}) };
  } catch {
    return undefined;
  }
}
