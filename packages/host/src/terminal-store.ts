import { chmodSync, existsSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export interface TerminalRecord {
  id: string;
  cwd: string;
  title: string;
  command?: string;
  cols: number;
  rows: number;
  createdAt: number;
  activeAt: number;
  exitCode: number | null;
  ended: boolean;
  buffer: string;
  /** The session it was opened for, if any. */
  sessionId?: string;
}

export interface TerminalFrame {
  frame: number;
  cols: number;
  rows: number;
  data: string;
}

export interface TerminalStoreStats {
  exists: boolean;
  path?: string;
  sizeBytes?: number;
  walBytes?: number;
  shmBytes?: number;
  terminalCount?: number;
  recoveredFromCorruption?: boolean;
  degraded?: boolean;
}

export interface TerminalStoreOptions {
  log?: (message: string) => void;
  fullIntegrityCheck?: boolean;
  skipIntegrityCheck?: boolean;
  onRuntimeError?: (info: { kind: "corrupt" | "full" | "io"; message: string }) => void;
}

const TERMINAL_SCHEMA = `
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA cache_size = -16000;
PRAGMA temp_store = MEMORY;
-- Keep mmap disabled: SQLite mmap can raise uncatchable SIGBUS/SIGSEGV on I/O errors or ENOSPC-damaged pages.
PRAGMA mmap_size = 0;
CREATE TABLE IF NOT EXISTS terminals (
  id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  command TEXT,
  cols INTEGER NOT NULL,
  rows INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  active_at INTEGER NOT NULL,
  exit_code INTEGER,
  ended INTEGER NOT NULL DEFAULT 0,
  buffer TEXT NOT NULL DEFAULT '',
  session_id TEXT
);
-- Original control sequences and geometry are needed to recover image and
-- keyboard state that a text-only screen serializer cannot represent.
CREATE TABLE IF NOT EXISTS terminal_frames (
  terminal_id TEXT NOT NULL,
  frame INTEGER NOT NULL,
  cols INTEGER NOT NULL,
  rows INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (terminal_id, frame)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS terminal_snapshots (
  terminal_id TEXT PRIMARY KEY,
  frame INTEGER NOT NULL,
  cols INTEGER NOT NULL,
  rows INTEGER NOT NULL,
  data TEXT NOT NULL
) WITHOUT ROWID;
`;

interface TerminalStatements {
  saveTerminal: StatementSync;
  appendTerminalFrame: StatementSync;
  lastTerminalFrame: StatementSync;
  saveTerminalSnapshot: StatementSync;
  terminalSnapshot: StatementSync;
  terminalFrameCandidates: StatementSync;
  terminalFramesRange: StatementSync;
}

export function deriveTerminalsDbPath(stateDbPath: string): string {
  if (!stateDbPath || stateDbPath === ":memory:") return ":memory:";
  const dir = dirname(stateDbPath);
  const name = basename(stateDbPath);
  if (name === "state.db") return join(dir, "terminals.db");
  const stem = name.replace(/\.db$/i, "");
  return join(dir, `${stem}-terminals.db`);
}

function enforcePrivatePermissions(path: string): void {
  if (process.platform === "win32" || !path || path === ":memory:") return;
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      if (existsSync(candidate)) chmodSync(candidate, 0o600);
    } catch {
      // Best-effort on restricted or virtual filesystems.
    }
  }
}

function safeFileSize(path: string): number | undefined {
  try {
    return existsSync(path) ? statSync(path).size : undefined;
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  const rec = error && typeof error === "object" ? (error as { code?: unknown; errstr?: unknown; message?: unknown }) : undefined;
  return `${String(rec?.code ?? "")} ${String(rec?.errstr ?? "")} ${error instanceof Error ? error.message : String(error)}`.toLowerCase();
}

export function classifyTerminalSqliteError(error: unknown): "corrupt" | "full" | "io" | "transient" | "other" {
  const text = errorText(error);
  if (text.includes("sqlite_full") || text.includes("enospc") || text.includes("database or disk is full")) {
    return "full";
  }
  if (text.includes("sqlite_busy") || text.includes("sqlite_locked") || text.includes("database is locked")) {
    return "transient";
  }
  if (
    text.includes("sqlite_corrupt") ||
    text.includes("sqlite_notadb") ||
    text.includes("database disk image is malformed") ||
    text.includes("file is not a database") ||
    text.includes("file is encrypted") ||
    text.includes("malformed database schema") ||
    text.includes("quick_check failed") ||
    text.includes("integrity_check failed")
  ) {
    return "corrupt";
  }
  if (text.includes("sqlite_ioerr") || text.includes("disk i/o error") || text.includes("eacces") || text.includes("eperm") || text.includes("readonly")) {
    return "io";
  }
  return "other";
}

function quarantineTerminalDb(path: string, reason: string, log?: (message: string) => void): string | undefined {
  if (!path || path === ":memory:") return undefined;
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
  let quarantinedMain: string | undefined;
  for (const suffix of ["", "-wal", "-shm"]) {
    const candidate = `${path}${suffix}`;
    if (!existsSync(candidate)) continue;
    const dest = `${candidate}.corrupt-${stamp}`;
    try {
      renameSync(candidate, dest);
      if (suffix === "") quarantinedMain = dest;
    } catch {
      // Best-effort quarantine for sidecar WAL/SHM files.
    }
  }
  log?.(
    `[terminals-store] database integrity check failed (${reason}); quarantined to ${quarantinedMain ?? `${path}.corrupt-${stamp}`} and recreated fresh terminals.db`,
  );
  return quarantinedMain;
}

/**
 * Isolated SQLite store for high-churn PTY terminal recordings and snapshots (`terminals.db`).
 *
 * Isolating terminal writes from `state.db` eliminates the largest source of WAL churn and
 * ensures terminal storage corruption or ENOSPC never endangers sessions, worktrees, or queues.
 */
export class TerminalStore {
  readonly path: string;
  recoveredFromCorruption: boolean;
  quarantinedPath?: string;

  private db: DatabaseSync;
  private stmts: TerminalStatements;
  private readonly log?: (message: string) => void;
  private readonly onRuntimeError?: TerminalStoreOptions["onRuntimeError"];
  private closed = false;
  private degraded = false;
  private lastErrorLogAt = 0;

  constructor(path: string, options?: TerminalStoreOptions) {
    this.path = path;
    this.log = options?.log;
    this.onRuntimeError = options?.onRuntimeError;

    const opened = this.openWithRecovery(!options?.skipIntegrityCheck, Boolean(options?.fullIntegrityCheck));
    this.db = opened.db;
    this.recoveredFromCorruption = opened.recovered;
    this.quarantinedPath = opened.quarantined;
    enforcePrivatePermissions(path);
    this.stmts = this.prepareStatements(this.db);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isDegraded(): boolean {
    return this.degraded;
  }

  private openAndPrepare(checkExisting: boolean, fullIntegrityCheck: boolean): DatabaseSync {
    const existedNonEmpty =
      checkExisting &&
      Boolean(this.path && this.path !== ":memory:") &&
      existsSync(this.path) &&
      (() => {
        try {
          return statSync(this.path).size > 0;
        } catch {
          return false;
        }
      })();
    const db = new DatabaseSync(this.path);
    try {
      db.exec("PRAGMA mmap_size = 0; PRAGMA busy_timeout = 5000;");
      if (existedNonEmpty) {
        const checkPragma = fullIntegrityCheck ? "integrity_check" : "quick_check";
        const rows = db.prepare(`PRAGMA ${checkPragma}(1)`).all() as Array<Record<string, unknown>>;
        const first = rows[0]?.[checkPragma];
        if (rows.length === 0 || String(first ?? "").toLowerCase() !== "ok") {
          throw new Error(`SQLITE_CORRUPT: ${checkPragma} failed: ${String(first ?? "empty result")}`);
        }
      }
      db.exec(TERMINAL_SCHEMA);
      const cols = new Set((db.prepare("PRAGMA table_info(terminals)").all() as { name: string }[]).map((c) => c.name));
      if (!cols.has("session_id")) db.exec("ALTER TABLE terminals ADD COLUMN session_id TEXT");
      return db;
    } catch (error) {
      try { db.close(); } catch {}
      throw error;
    }
  }

  private openWithRecovery(
    checkExisting: boolean,
    fullIntegrityCheck: boolean,
  ): { db: DatabaseSync; recovered: boolean; quarantined?: string } {
    let db: DatabaseSync | undefined;
    try {
      db = this.openAndPrepare(checkExisting, fullIntegrityCheck);
      return { db, recovered: false };
    } catch (error) {
      if (this.path && this.path !== ":memory:" && classifyTerminalSqliteError(error) === "corrupt") {
        try { db?.close(); } catch {}
        const reason = error instanceof Error ? error.message : String(error);
        const quarantined = quarantineTerminalDb(this.path, reason, this.log);
        db = this.openAndPrepare(false, false);
        return { db, recovered: true, quarantined };
      }
      try { db?.close(); } catch {}
      throw error;
    }
  }

  private prepareStatements(db: DatabaseSync): TerminalStatements {
    return {
      saveTerminal: db.prepare(
        `INSERT INTO terminals (id, cwd, title, command, cols, rows, created_at, active_at, exit_code, ended, buffer, session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, cols = excluded.cols, rows = excluded.rows,
           active_at = excluded.active_at, exit_code = excluded.exit_code, ended = excluded.ended, buffer = excluded.buffer`,
      ),
      appendTerminalFrame: db.prepare(
        "INSERT OR REPLACE INTO terminal_frames (terminal_id, frame, cols, rows, data) VALUES (?, ?, ?, ?, ?)",
      ),
      lastTerminalFrame: db.prepare("SELECT MAX(frame) AS frame FROM terminal_frames WHERE terminal_id = ?"),
      saveTerminalSnapshot: db.prepare(
        "INSERT OR REPLACE INTO terminal_snapshots (terminal_id, frame, cols, rows, data) VALUES (?, ?, ?, ?, ?)",
      ),
      terminalSnapshot: db.prepare("SELECT frame, cols, rows, data FROM terminal_snapshots WHERE terminal_id = ?"),
      terminalFrameCandidates: db.prepare(
        "SELECT frame, octet_length(data) AS bytes FROM terminal_frames WHERE terminal_id = ? AND frame > ? AND frame <= ? ORDER BY frame LIMIT 256",
      ),
      terminalFramesRange: db.prepare(
        "SELECT frame, cols, rows, data FROM terminal_frames WHERE terminal_id = ? AND frame > ? AND frame <= ? ORDER BY frame",
      ),
    };
  }

  /**
   * Moves terminal rows from `state.db` into `terminals.db`. Runs on every start and only finds rows when something
   * left them there: the first start after upgrading, or terminals an older LinkShell created after a rollback.
   * Every statement is an upsert, so a crash between the copy and the delete just copies again next time.
   * Frames are copied whole: replay needs every frame after a terminal's snapshot, and a partial copy would leave
   * a gap. Older stores kept at most 8,192 frames per terminal, and the primary-key order streams without a sort.
   */
  migrateFromLegacyStateDb(stateDb: DatabaseSync): number {
    if (this.closed) return 0;
    try {
      const legacyTables = new Set(
        (stateDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name?: string }[])
          .map((row) => String(row.name ?? "")),
      );
      if (!legacyTables.has("terminals")) return 0;

      const legacyTerms = stateDb.prepare("SELECT * FROM terminals").all() as Record<string, unknown>[];
      const legacySnaps = legacyTables.has("terminal_snapshots")
        ? (stateDb.prepare("SELECT * FROM terminal_snapshots").all() as Record<string, unknown>[])
        : [];
      const hasLegacyFrames =
        legacyTables.has("terminal_frames") &&
        Boolean(stateDb.prepare("SELECT 1 FROM terminal_frames LIMIT 1").get());
      if (legacyTerms.length === 0 && legacySnaps.length === 0 && !hasLegacyFrames) return 0;
      let migratedFrames = 0;

      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of legacyTerms) {
          this.stmts.saveTerminal.run(
            String(row.id),
            String(row.cwd),
            String(row.title),
            row.command === null || row.command === undefined ? null : String(row.command),
            Number(row.cols),
            Number(row.rows),
            Number(row.created_at),
            Number(row.active_at),
            row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
            Number(row.ended ?? 0),
            String(row.buffer ?? ""),
            row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
          );
        }
        for (const snap of legacySnaps) {
          this.stmts.saveTerminalSnapshot.run(
            String(snap.terminal_id),
            Number(snap.frame),
            Number(snap.cols),
            Number(snap.rows),
            String(snap.data),
          );
        }
        if (hasLegacyFrames) {
          const iter = stateDb
            .prepare("SELECT terminal_id, frame, cols, rows, data FROM terminal_frames ORDER BY terminal_id, frame")
            .iterate() as Iterable<Record<string, unknown>>;
          for (const frame of iter) {
            this.stmts.appendTerminalFrame.run(
              String(frame.terminal_id),
              Number(frame.frame),
              Number(frame.cols),
              Number(frame.rows),
              String(frame.data ?? ""),
            );
            migratedFrames += 1;
          }
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw error;
      }

      // Clear copied rows from state.db while preserving the empty tables for backward compatibility.
      stateDb.exec("BEGIN IMMEDIATE");
      try {
        if (legacyTables.has("terminal_frames")) stateDb.prepare("DELETE FROM terminal_frames").run();
        if (legacyTables.has("terminal_snapshots")) stateDb.prepare("DELETE FROM terminal_snapshots").run();
        stateDb.prepare("DELETE FROM terminals").run();
        stateDb.exec("COMMIT");
      } catch {
        try { stateDb.exec("ROLLBACK"); } catch {}
      }

      this.log?.(
        `[terminals-store] migrated ${legacyTerms.length} terminal(s), ${legacySnaps.length} snapshot(s), and ${migratedFrames} frame(s) from state.db`,
      );
      return legacyTerms.length + legacySnaps.length + migratedFrames;
    } catch (error) {
      this.log?.(`[terminals-store] legacy migration skipped: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  }

  private handleRuntimeError(op: string, error: unknown): boolean {
    const kind = classifyTerminalSqliteError(error);
    const message = error instanceof Error ? error.message : String(error);
    const now = Date.now();
    if (now - this.lastErrorLogAt >= 10_000) {
      this.lastErrorLogAt = now;
      this.log?.(`[terminals-store] ${op} failed (${kind}): ${message}`);
    }
    if (kind === "corrupt") {
      this.onRuntimeError?.({ kind: "corrupt", message });
      if (this.path && this.path !== ":memory:") {
        try { this.db.close(); } catch {}
        try {
          this.quarantinedPath = quarantineTerminalDb(this.path, `${op}: ${message}`, this.log);
          this.db = this.openAndPrepare(false, false);
          this.stmts = this.prepareStatements(this.db);
          this.recoveredFromCorruption = true;
          this.degraded = false;
          enforcePrivatePermissions(this.path);
          return true;
        } catch (reopenError) {
          this.degraded = true;
          this.log?.(`[terminals-store] hot recovery failed: ${reopenError instanceof Error ? reopenError.message : String(reopenError)}`);
          return false;
        }
      }
      this.degraded = true;
      return false;
    }
    if (kind === "full" || kind === "io") {
      this.degraded = true;
      this.onRuntimeError?.({ kind, message });
      return false;
    }
    return false;
  }

  private runGuarded<T>(op: string, fallback: T, fn: () => T): T {
    if (this.closed) return fallback;
    try {
      const result = fn();
      if (this.degraded) this.degraded = false;
      return result;
    } catch (error) {
      const recovered = this.handleRuntimeError(op, error);
      if (recovered) {
        try {
          return fn();
        } catch {
          return fallback;
        }
      }
      return fallback;
    }
  }

  saveTerminal(t: TerminalRecord): void {
    this.runGuarded("saveTerminal", undefined, () => {
      this.stmts.saveTerminal.run(
        t.id,
        t.cwd,
        t.title,
        t.command ?? null,
        t.cols,
        t.rows,
        t.createdAt,
        t.activeAt,
        t.exitCode,
        t.ended ? 1 : 0,
        t.buffer,
        t.sessionId ?? null,
      );
    });
  }

  listTerminals(): TerminalRecord[] {
    return this.runGuarded("listTerminals", [], () => {
      const rows = this.db.prepare("SELECT * FROM terminals ORDER BY active_at DESC").all() as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        cwd: String(row.cwd),
        title: String(row.title),
        command: row.command ? String(row.command) : undefined,
        cols: Number(row.cols),
        rows: Number(row.rows),
        createdAt: Number(row.created_at),
        activeAt: Number(row.active_at),
        exitCode: row.exit_code === null ? null : Number(row.exit_code),
        ended: Number(row.ended) === 1,
        buffer: String(row.buffer),
        sessionId: row.session_id ? String(row.session_id) : undefined,
      }));
    });
  }

  appendTerminalFrame(id: string, frame: number, cols: number, rows: number, data: string): void {
    this.runGuarded("appendTerminalFrame", undefined, () => {
      this.stmts.appendTerminalFrame.run(id, frame, cols, rows, data);
    });
  }

  appendTerminalFrames(id: string, frames: readonly TerminalFrame[]): void {
    if (frames.length === 0) return;
    this.runGuarded("appendTerminalFrames", undefined, () => {
      if (frames.length === 1) {
        const f = frames[0]!;
        this.stmts.appendTerminalFrame.run(id, f.frame, f.cols, f.rows, f.data);
        return;
      }
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const f of frames) {
          this.stmts.appendTerminalFrame.run(id, f.frame, f.cols, f.rows, f.data);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw error;
      }
    });
  }

  lastTerminalFrame(id: string): number {
    return this.runGuarded("lastTerminalFrame", 0, () => {
      const row = this.stmts.lastTerminalFrame.get(id) as { frame: number | null };
      return row.frame ?? 0;
    });
  }

  saveTerminalSnapshot(id: string, snapshot: TerminalFrame): void {
    this.runGuarded("saveTerminalSnapshot", undefined, () => {
      this.stmts.saveTerminalSnapshot.run(id, snapshot.frame, snapshot.cols, snapshot.rows, snapshot.data);
    });
  }

  terminalSnapshot(id: string): TerminalFrame | undefined {
    return this.runGuarded("terminalSnapshot", undefined, () => {
      return this.stmts.terminalSnapshot.get(id) as TerminalFrame | undefined;
    });
  }

  terminalFrames(id: string, after: number, through: number): TerminalFrame[] {
    return this.runGuarded("terminalFrames", [], () => {
      const candidates = this.stmts.terminalFrameCandidates.all(id, after, through) as { frame: number; bytes: number }[];
      let end = after;
      let bytes = 0;
      for (const candidate of candidates) {
        if (end > after && bytes + candidate.bytes > 512 * 1024) break;
        bytes += candidate.bytes;
        end = candidate.frame;
      }
      return this.stmts.terminalFramesRange.all(id, after, end) as unknown as TerminalFrame[];
    });
  }

  deleteTerminal(id: string): void {
    this.runGuarded("deleteTerminal", undefined, () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("DELETE FROM terminal_snapshots WHERE terminal_id = ?").run(id);
        this.db.prepare("DELETE FROM terminal_frames WHERE terminal_id = ?").run(id);
        this.db.prepare("DELETE FROM terminals WHERE id = ?").run(id);
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw error;
      }
    });
  }

  prune(options: { terminalCutoff: number; maxTerminalFrames: number; idle: boolean; useTruncate: boolean }): number {
    return this.runGuarded("prune", 0, () => {
      let pruned = 0;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        pruned += Number(
          this.db
            .prepare(
              `DELETE FROM terminal_frames
               WHERE terminal_id IN (SELECT id FROM terminals WHERE ended = 1 AND active_at < ?)`,
            )
            .run(options.terminalCutoff).changes,
        );

        const oversizedTerminals = this.db
          .prepare(
            `SELECT terminal_id
             FROM terminal_frames
             GROUP BY terminal_id
             HAVING COUNT(*) > ?`,
          )
          .all(options.maxTerminalFrames) as { terminal_id: string }[];
        if (oversizedTerminals.length > 0) {
          const windowCutoffStmt = this.db.prepare(
            `SELECT frame FROM terminal_frames
             WHERE terminal_id = ?
             ORDER BY frame DESC
             LIMIT 1 OFFSET ?`,
          );
          const pruneWindowStmt = this.db.prepare(
            "DELETE FROM terminal_frames WHERE terminal_id = ? AND frame < ?",
          );
          for (const { terminal_id: terminalId } of oversizedTerminals) {
            const row = windowCutoffStmt.get(terminalId, options.maxTerminalFrames - 1) as { frame: number } | undefined;
            if (row !== undefined) {
              // Never prune past `terminal_snapshots.frame` or replay from the snapshot would have a gap.
              const snap = this.stmts.terminalSnapshot.get(terminalId) as { frame: number } | undefined;
              const cutoff = snap ? Math.min(row.frame, snap.frame + 1) : row.frame;
              if (cutoff > 1) {
                pruned += Number(pruneWindowStmt.run(terminalId, cutoff).changes);
              }
            }
          }
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw error;
      }

      if (options.idle) {
        try {
          this.db.exec("PRAGMA incremental_vacuum(256)");
        } catch {
          // Best-effort freelist reclamation.
        }
      }
      try {
        this.db.exec(`PRAGMA wal_checkpoint(${options.useTruncate ? "TRUNCATE" : "PASSIVE"})`);
      } catch {
        // Best-effort checkpoint.
      }
      enforcePrivatePermissions(this.path);
      return pruned;
    });
  }

  stats(): TerminalStoreStats {
    if (!this.path || this.path === ":memory:") {
      const terminalCount = this.runGuarded("stats", 0, () =>
        Number((this.db.prepare("SELECT COUNT(*) AS n FROM terminals").get() as { n?: number } | undefined)?.n ?? 0),
      );
      return {
        exists: true,
        terminalCount,
        recoveredFromCorruption: this.recoveredFromCorruption,
        degraded: this.degraded,
      };
    }
    const sizeBytes = safeFileSize(this.path);
    const walBytes = safeFileSize(`${this.path}-wal`) ?? 0;
    const shmBytes = safeFileSize(`${this.path}-shm`) ?? 0;
    const terminalCount = this.runGuarded("stats", 0, () =>
      Number((this.db.prepare("SELECT COUNT(*) AS n FROM terminals").get() as { n?: number } | undefined)?.n ?? 0),
    );
    return {
      exists: sizeBytes !== undefined,
      path: this.path,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      walBytes,
      shmBytes,
      terminalCount,
      recoveredFromCorruption: this.recoveredFromCorruption,
      degraded: this.degraded,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Ignore checkpoint failure on close.
    }
    try {
      this.db.close();
    } catch {
      // Ignore close failure if already broken.
    }
    enforcePrivatePermissions(this.path);
  }
}
