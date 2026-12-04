import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DESKTOP_CRASH_LOG_FILENAME = "desktop-crash.log";
export const DESKTOP_CRASH_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const DESKTOP_CRASH_LOG_MAX_ARCHIVES = 2;

export interface RendererCrashDetails {
  reason?: string;
  exitCode?: number;
}

export interface ChildProcessCrashDetails {
  type?: string;
  reason?: string;
  exitCode?: number;
  serviceName?: string;
  name?: string;
}

export interface CrashLogOptions {
  version?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => Date;
  maxBytes?: number;
  maxArchives?: number;
  memoryUsage?: () => NodeJS.MemoryUsage;
}

export interface CrashLogEntry {
  ts: string;
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  kind: "renderer" | "child-process";
  reason: string;
  exitCode: number;
  processType?: string;
  serviceName?: string;
  name?: string;
  memory: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strips bearer tokens, JWTs, capabilities, tickets, hex secrets, and home paths before persisting to disk. */
export function redactCrashText(value: string, home?: string): string {
  let out = value;
  for (const dir of [home, homedir()].filter((item): item is string => Boolean(item && item.length > 1))) {
    const clean = dir.replace(/[\\/]+$/, "");
    if (!clean) continue;
    out = out.replace(new RegExp(escapeRegExp(clean), "gi"), "~");
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[jwt-redacted]")
    .replace(/(desktop=)[A-Za-z0-9_-]{12,}/gi, "$1[redacted]")
    .replace(/(ticket=)[A-Za-z0-9_-]{12,}/gi, "$1[redacted]")
    .replace(/(token=)[A-Za-z0-9_-]{12,}/gi, "$1[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{16,})\b/g, "[key-redacted]")
    .replace(/\b[0-9a-f]{64}\b/gi, "[hex-redacted]")
    .replace(/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, "[email]@$2");
  return out.slice(0, 512);
}

function tightenMode(filePath: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // Non-fatal on filesystems without POSIX mode support.
  }
}

function rotateCrashLogIfNeeded(logPath: string, maxBytes: number, maxArchives: number): void {
  let size: number;
  try {
    size = statSync(logPath).size;
  } catch {
    return;
  }
  if (size < maxBytes) return;
  const keep = Math.max(1, Math.floor(maxArchives));
  for (let i = keep - 1; i >= 1; i -= 1) {
    const src = `${logPath}.${i}`;
    const dst = `${logPath}.${i + 1}`;
    try {
      if (existsSync(src)) {
        renameSync(src, dst);
        tightenMode(dst, 0o600);
      }
    } catch {
      // Ignore individual archive rotation races.
    }
  }
  try {
    renameSync(logPath, `${logPath}.1`);
    tightenMode(`${logPath}.1`, 0o600);
  } catch {
    // Ignore rotation error so the new crash record is still attempted.
  }
}

function appendCrashRecord(
  home: string,
  entry: CrashLogEntry,
  options: Pick<CrashLogOptions, "maxBytes" | "maxArchives"> = {},
): CrashLogEntry | undefined {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    tightenMode(home, 0o700);
    const logPath = join(home, DESKTOP_CRASH_LOG_FILENAME);
    const maxBytes = options.maxBytes ?? DESKTOP_CRASH_LOG_MAX_BYTES;
    const maxArchives = options.maxArchives ?? DESKTOP_CRASH_LOG_MAX_ARCHIVES;
    rotateCrashLogIfNeeded(logPath, maxBytes, maxArchives);
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    tightenMode(logPath, 0o600);
    return entry;
  } catch {
    // Crash logging must never throw back into Electron's event loop.
    return undefined;
  }
}

function snapshotMemory(readMemory?: () => NodeJS.MemoryUsage): CrashLogEntry["memory"] {
  try {
    const mem = (readMemory ?? process.memoryUsage)();
    return {
      rss: mem.rss,
      heapTotal: mem.heapTotal,
      heapUsed: mem.heapUsed,
      external: mem.external,
    };
  } catch {
    return { rss: 0, heapTotal: 0, heapUsed: 0, external: 0 };
  }
}

/** Writes one redacted JSONL entry for Electron `render-process-gone` into `<home>/desktop-crash.log`. */
export function recordRendererCrash(
  home: string,
  details: RendererCrashDetails,
  options: CrashLogOptions = {},
): CrashLogEntry | undefined {
  const entry: CrashLogEntry = {
    ts: (options.now?.() ?? new Date()).toISOString(),
    version: options.version ?? "",
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    kind: "renderer",
    reason: redactCrashText(typeof details.reason === "string" && details.reason ? details.reason : "unknown", home),
    exitCode: typeof details.exitCode === "number" && Number.isFinite(details.exitCode) ? details.exitCode : -1,
    memory: snapshotMemory(options.memoryUsage),
  };
  return appendCrashRecord(home, entry, options);
}

/** Writes one redacted JSONL entry for Electron `child-process-gone` into `<home>/desktop-crash.log`. */
export function recordChildProcessCrash(
  home: string,
  details: ChildProcessCrashDetails,
  options: CrashLogOptions = {},
): CrashLogEntry | undefined {
  const processType = typeof details.type === "string" && details.type ? redactCrashText(details.type, home) : undefined;
  const serviceName = typeof details.serviceName === "string" && details.serviceName ? redactCrashText(details.serviceName, home) : undefined;
  const name = typeof details.name === "string" && details.name ? redactCrashText(details.name, home) : undefined;
  const entry: CrashLogEntry = {
    ts: (options.now?.() ?? new Date()).toISOString(),
    version: options.version ?? "",
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    kind: "child-process",
    reason: redactCrashText(typeof details.reason === "string" && details.reason ? details.reason : "unknown", home),
    exitCode: typeof details.exitCode === "number" && Number.isFinite(details.exitCode) ? details.exitCode : -1,
    ...(processType ? { processType } : {}),
    ...(serviceName ? { serviceName } : {}),
    ...(name ? { name } : {}),
    memory: snapshotMemory(options.memoryUsage),
  };
  return appendCrashRecord(home, entry, options);
}
