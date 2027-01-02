import { existsSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

// A state.db made before the schema asked for `auto_vacuum = INCREMENTAL` never gives space back: SQLite
// changes that mode only through a full VACUUM. VACUUM rewrites every live page and needs the database to
// itself, so the host does it once, at startup before it serves, and only when it is quick and worth it.
// After that, maintenance's `incremental_vacuum` returns freed pages as slimming frees them.

const MB = 1024 * 1024;
/** VACUUM takes about 5 ms per live MB on an SSD (a 301 MB real state.db: 1.45 s), so at most about two seconds. */
const DEFAULT_MAX_LIVE_BYTES = 384 * MB;
const MIN_FREE_BYTES = 64 * MB;
const MIN_FREE_RATIO = 0.25;

export interface StartupVacuumPlan {
  run: boolean;
  reason: string;
  autoVacuum?: number;
  pageSize?: number;
  liveBytes?: number;
  freeBytes?: number;
}

export interface StartupVacuumOptions {
  /** Skip when more live data than this would be rewritten. Default `LINKSHELL_STARTUP_VACUUM_MAX_MB` or 384 MB. */
  maxLiveBytes?: number;
  /** Free space on the volumes, for tests. */
  diskFree?: (path: string) => number;
}

function defaultMaxLive(): number {
  const mb = Number(process.env.LINKSHELL_STARTUP_VACUUM_MAX_MB);
  return Number.isFinite(mb) && mb >= 0 ? mb * MB : DEFAULT_MAX_LIVE_BYTES;
}

function diskFree(path: string): number {
  const fs = statfsSync(path);
  return Number(fs.bavail) * Number(fs.bsize);
}

/** Reads a few pragmas (milliseconds) and decides whether the one-time VACUUM should run now. */
export function planStartupVacuum(path: string, options: StartupVacuumOptions = {}): StartupVacuumPlan {
  if (!path || path === ":memory:" || !existsSync(path) || statSync(path).size === 0) return { run: false, reason: "no database" };
  let db: DatabaseSync | undefined;
  let autoVacuum: number, pageSize: number, pageCount: number, freePages: number;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA mmap_size = 0; PRAGMA busy_timeout = 1000;");
    const get = (pragma: string) => Number(Object.values(db!.prepare(`PRAGMA ${pragma}`).get() ?? {})[0] ?? 0);
    autoVacuum = get("auto_vacuum");
    pageSize = get("page_size");
    pageCount = get("page_count");
    freePages = get("freelist_count");
  } catch (error) {
    return { run: false, reason: `unreadable: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    try { db?.close(); } catch {}
  }
  const liveBytes = (pageCount - freePages) * pageSize;
  const freeBytes = freePages * pageSize;
  const plan = { autoVacuum, pageSize, liveBytes, freeBytes };
  if (autoVacuum === 2) return { ...plan, run: false, reason: "already incremental" };
  if (freeBytes < MIN_FREE_BYTES && freePages < pageCount * MIN_FREE_RATIO) return { ...plan, run: false, reason: "little free space to reclaim" };
  const maxLive = options.maxLiveBytes ?? defaultMaxLive();
  if (liveBytes > maxLive) return { ...plan, run: false, reason: `live data ${Math.round(liveBytes / MB)} MB over ${Math.round(maxLive / MB)} MB` };
  // VACUUM builds the new database in a temporary file, then writes every page through the WAL.
  const free = options.diskFree ?? diskFree;
  try {
    if (free(dirname(path)) < 2 * liveBytes || free(tmpdir()) < liveBytes) return { ...plan, run: false, reason: "not enough free disk" };
  } catch {
    return { ...plan, run: false, reason: "free disk unknown" };
  }
  return { ...plan, run: true, reason: "reclaim" };
}

// Inline and built-ins only, like the store's read worker, so it runs from sources, dist and bundles alike.
const VACUUM_WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
try {
  db = new DatabaseSync(workerData.path);
  db.exec("PRAGMA mmap_size = 0; PRAGMA busy_timeout = 2000;");
  db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  db.exec("VACUUM");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const mode = Number(Object.values(db.prepare("PRAGMA auto_vacuum").get())[0]);
  parentPort.postMessage({ ok: true, mode });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error && error.message ? error.message : String(error) });
} finally {
  try { db && db.close(); } catch {}
}
`;

export interface StartupVacuumResult extends StartupVacuumPlan {
  durationMs?: number;
  beforeBytes?: number;
  afterBytes?: number;
}

/**
 * Converts a legacy state.db to incremental auto-vacuum with one VACUUM when `planStartupVacuum` says so.
 * Call before anything else opens the database. The VACUUM runs on a worker thread so the event loop
 * stays free; a failure (another process reading, a full disk) leaves the database as it was.
 */
export async function vacuumStateDbAtStartup(
  path: string,
  options: StartupVacuumOptions & { log?: (message: string) => void } = {},
): Promise<StartupVacuumResult> {
  const plan = planStartupVacuum(path, options);
  if (!plan.run) return plan;
  const size = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
  const beforeBytes = size(path) + size(`${path}-wal`);
  const started = Date.now();
  const outcome = await new Promise<{ ok: boolean; mode?: number; error?: string }>((resolve) => {
    const worker = new Worker(VACUUM_WORKER_SCRIPT, { eval: true, workerData: { path } });
    worker.once("message", (message: { ok: boolean; mode?: number; error?: string }) => resolve(message));
    worker.once("error", (error) => resolve({ ok: false, error: error.message }));
    worker.once("exit", (code) => resolve({ ok: false, error: `worker exited (${code})` }));
  });
  const durationMs = Date.now() - started;
  const afterBytes = size(path) + size(`${path}-wal`);
  if (!outcome.ok) {
    options.log?.(`[store] startup VACUUM skipped after ${durationMs} ms: ${outcome.error}`);
    return { ...plan, run: false, reason: `failed: ${outcome.error}`, durationMs, beforeBytes, afterBytes };
  }
  options.log?.(
    `[store] startup VACUUM: ${Math.round(beforeBytes / MB)} MB -> ${Math.round(afterBytes / MB)} MB in ${durationMs} ms (auto_vacuum ${outcome.mode})`,
  );
  return { ...plan, autoVacuum: outcome.mode, durationMs, beforeBytes, afterBytes };
}
