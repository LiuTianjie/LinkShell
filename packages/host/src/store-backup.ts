import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const BACKUP_SCHEMA_VERSION = 1;
const MAX_DRIVER_STATE_VALUE_BYTES = 32 * 1024;
const MAX_REMOVED_SESSIONS = 50_000;
const MAX_BACKUP_BYTES = 8 * 1024 * 1024;

interface SessionMetaEntry {
  id: string;
  agent: string;
  nativeId: string;
  title: string | null;
  customTitle: string | null;
  preview: string | null;
  cwd: string;
  model: string | null;
  createdAt: number;
  updatedAt: number;
  archived: number;
}

interface WorktreeBackupEntry {
  path: string;
  branch: string;
  source: string;
  sourceCwd: string;
  base: string;
  createdAt: number;
}

interface QueuedMessageBackupEntry {
  sessionId: string;
  clientMessageId: string;
  position: number;
  content: string;
  createdAt: number;
  updatedAt: number;
}

interface RemovedSessionBackupEntry {
  id: string;
  ts: number;
}

interface DriverStateBackupEntry {
  sessionId: string;
  key: string;
  value: string;
}

interface AgentStateBackupEntry {
  agent: string;
  key: string;
  value: string;
}

export interface StateMetadataBackup {
  schema: 1;
  savedAt: number;
  sessions: SessionMetaEntry[];
  worktrees: WorktreeBackupEntry[];
  queuedMessages: QueuedMessageBackupEntry[];
  removedSessions: RemovedSessionBackupEntry[];
  driverState: DriverStateBackupEntry[];
  agentState: AgentStateBackupEntry[];
}

export interface MetadataRestoreResult {
  restored: boolean;
  sessions: number;
  worktrees: number;
  queuedMessages: number;
  removedSessions: number;
  driverState: number;
  agentState: number;
}

export function deriveMetadataBackupPath(stateDbPath: string): string | undefined {
  if (!stateDbPath || stateDbPath === ":memory:") return undefined;
  const dir = dirname(stateDbPath);
  const name = basename(stateDbPath);
  if (name === "state.db") return join(dir, "state-meta.backup.json");
  const stem = name.replace(/\.db$/i, "");
  return join(dir, `${stem}-meta.backup.json`);
}

function enforcePrivateMode(path: string): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best-effort on restricted filesystems.
  }
}

/**
 * Exports compact, high-value user metadata from `state.db` into an atomically written JSON backup
 * (`state-meta.backup.json`). Never overwrites an existing non-empty backup with an empty database.
 */
export function writeMetadataBackup(
  db: DatabaseSync,
  backupPath: string | undefined,
  log?: (message: string) => void,
): boolean {
  if (!backupPath) return false;
  try {
    const sessions = (
      db
        .prepare(
          `SELECT id, agent, native_id, title, custom_title, preview, cwd, model, created_at, updated_at, archived
           FROM sessions`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({
      id: String(row.id),
      agent: String(row.agent),
      nativeId: String(row.native_id),
      title: row.title === null || row.title === undefined ? null : String(row.title),
      customTitle: row.custom_title === null || row.custom_title === undefined ? null : String(row.custom_title),
      preview: row.preview === null || row.preview === undefined ? null : String(row.preview),
      cwd: String(row.cwd),
      model: row.model === null || row.model === undefined ? null : String(row.model),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archived: Number(row.archived ?? 0),
    }));

    const worktrees = (
      db.prepare("SELECT path, branch, source, source_cwd, base, created_at FROM worktrees").all() as Array<Record<string, unknown>>
    ).map((row) => ({
      path: String(row.path),
      branch: String(row.branch),
      source: String(row.source),
      sourceCwd: String(row.source_cwd),
      base: String(row.base),
      createdAt: Number(row.created_at),
    }));

    const queuedMessages = (
      db
        .prepare(
          `SELECT session_id, client_message_id, position, content, created_at, updated_at
           FROM queued_messages
           WHERE status = 'queued'
           ORDER BY session_id ASC, position ASC`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({
      sessionId: String(row.session_id),
      clientMessageId: String(row.client_message_id),
      position: Number(row.position),
      content: String(row.content),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));

    const removedSessions = (
      db
        .prepare("SELECT id, ts FROM removed_sessions ORDER BY ts DESC LIMIT ?")
        .all(MAX_REMOVED_SESSIONS) as Array<Record<string, unknown>>
    ).map((row) => ({
      id: String(row.id),
      ts: Number(row.ts),
    }));

    const driverState = (
      db
        .prepare(
          `SELECT session_id, key, value
           FROM driver_state
           WHERE length(CAST(value AS BLOB)) <= ?`,
        )
        .all(MAX_DRIVER_STATE_VALUE_BYTES) as Array<Record<string, unknown>>
    ).map((row) => ({
      sessionId: String(row.session_id),
      key: String(row.key),
      value: String(row.value),
    }));

    const agentState = (
      db
        .prepare(
          `SELECT agent, key, value
           FROM agent_state
           WHERE length(CAST(value AS BLOB)) <= ?`,
        )
        .all(MAX_DRIVER_STATE_VALUE_BYTES) as Array<Record<string, unknown>>
    ).map((row) => ({
      agent: String(row.agent),
      key: String(row.key),
      value: String(row.value),
    }));

    const totalItems =
      sessions.length +
      worktrees.length +
      queuedMessages.length +
      removedSessions.length +
      driverState.length +
      agentState.length;

    // Guard: never overwrite an existing backup with a freshly created empty database.
    if (totalItems === 0 && existsSync(backupPath)) {
      return false;
    }

    const payload: StateMetadataBackup = {
      schema: BACKUP_SCHEMA_VERSION,
      savedAt: Date.now(),
      sessions,
      worktrees,
      queuedMessages,
      removedSessions,
      driverState,
      agentState,
    };
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_BACKUP_BYTES) {
      return false;
    }

    const tmpPath = `${backupPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
      enforcePrivateMode(tmpPath);
      renameSync(tmpPath, backupPath);
      enforcePrivateMode(backupPath);
      return true;
    } catch (error) {
      try { unlinkSync(tmpPath); } catch {}
      throw error;
    }
  } catch (error) {
    log?.(`[store] metadata backup write skipped: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Driver-state keys that describe the event log itself, meaningless once state.db's events are gone. */
const EVENT_LOG_DRIVER_STATE_KEYS = new Set(["archived-slimmed", "slimmed-seq", "asyncQuestions", "imported", "compacted-seq"]);

/**
 * Restores user metadata from `state-meta.backup.json` into a freshly recreated `state.db`
 * immediately after corruption quarantine. Native sessions are restored as `offline` with
 * `last_seq = 0` so native history can re-hydrate cleanly while preserving titles, archives,
 * worktrees, deletion tombstones, and queued prompts.
 */
export function restoreMetadataBackup(
  db: DatabaseSync,
  backupPath: string | undefined,
  log?: (message: string) => void,
): MetadataRestoreResult {
  const empty: MetadataRestoreResult = {
    restored: false,
    sessions: 0,
    worktrees: 0,
    queuedMessages: 0,
    removedSessions: 0,
    driverState: 0,
    agentState: 0,
  };
  if (!backupPath || !existsSync(backupPath)) return empty;

  let parsed: StateMetadataBackup;
  try {
    const raw = readFileSync(backupPath, "utf8");
    const candidate = JSON.parse(raw) as Partial<StateMetadataBackup>;
    if (!candidate || candidate.schema !== BACKUP_SCHEMA_VERSION) return empty;
    parsed = {
      schema: BACKUP_SCHEMA_VERSION,
      savedAt: Number(candidate.savedAt ?? 0),
      sessions: Array.isArray(candidate.sessions) ? candidate.sessions : [],
      worktrees: Array.isArray(candidate.worktrees) ? candidate.worktrees : [],
      queuedMessages: Array.isArray(candidate.queuedMessages) ? candidate.queuedMessages : [],
      removedSessions: Array.isArray(candidate.removedSessions) ? candidate.removedSessions : [],
      driverState: Array.isArray(candidate.driverState) ? candidate.driverState : [],
      agentState: Array.isArray(candidate.agentState) ? candidate.agentState : [],
    };
  } catch (error) {
    log?.(`[store] metadata backup unreadable: ${error instanceof Error ? error.message : String(error)}`);
    return empty;
  }

  const insertSession = db.prepare(
    `INSERT OR IGNORE INTO sessions
      (id, agent, native_id, title, custom_title, preview, cwd, state, pending_permissions, model, created_at, updated_at, last_seq, archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'offline', 0, ?, ?, ?, 0, ?)`,
  );
  const insertWorktree = db.prepare(
    `INSERT OR IGNORE INTO worktrees (path, branch, source, source_cwd, base, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertClientMessage = db.prepare(
    `INSERT OR IGNORE INTO client_messages (session_id, client_message_id, ts, status)
     VALUES (?, ?, ?, 'queued')`,
  );
  const insertQueuedMessage = db.prepare(
    `INSERT OR IGNORE INTO queued_messages (session_id, client_message_id, position, content, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
  );
  const insertRemoved = db.prepare("INSERT OR IGNORE INTO removed_sessions (id, ts) VALUES (?, ?)");
  const insertDriverState = db.prepare("INSERT OR IGNORE INTO driver_state (session_id, key, value) VALUES (?, ?, ?)");
  const insertAgentState = db.prepare("INSERT OR IGNORE INTO agent_state (agent, key, value) VALUES (?, ?, ?)");

  const counts: MetadataRestoreResult = { ...empty };
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const s of parsed.sessions) {
      if (!s || typeof s.id !== "string" || typeof s.agent !== "string" || typeof s.nativeId !== "string" || typeof s.cwd !== "string") {
        continue;
      }
      const res = insertSession.run(
        s.id,
        s.agent,
        s.nativeId,
        typeof s.title === "string" ? s.title : null,
        typeof s.customTitle === "string" ? s.customTitle : null,
        typeof s.preview === "string" ? s.preview : null,
        s.cwd,
        typeof s.model === "string" ? s.model : null,
        Number.isFinite(s.createdAt) ? s.createdAt : Date.now(),
        Number.isFinite(s.updatedAt) ? s.updatedAt : Date.now(),
        s.archived ? 1 : 0,
      );
      if (Number(res.changes) > 0) counts.sessions += 1;
    }

    for (const w of parsed.worktrees) {
      if (!w || typeof w.path !== "string" || typeof w.branch !== "string" || typeof w.source !== "string") continue;
      const res = insertWorktree.run(
        w.path,
        w.branch,
        w.source,
        typeof w.sourceCwd === "string" ? w.sourceCwd : w.source,
        typeof w.base === "string" ? w.base : "",
        Number.isFinite(w.createdAt) ? w.createdAt : Date.now(),
      );
      if (Number(res.changes) > 0) counts.worktrees += 1;
    }

    for (const q of parsed.queuedMessages) {
      if (!q || typeof q.sessionId !== "string" || typeof q.clientMessageId !== "string" || typeof q.content !== "string") continue;
      insertClientMessage.run(q.sessionId, q.clientMessageId, Number.isFinite(q.createdAt) ? q.createdAt : Date.now());
      const res = insertQueuedMessage.run(
        q.sessionId,
        q.clientMessageId,
        Number.isFinite(q.position) ? q.position : 0,
        q.content,
        Number.isFinite(q.createdAt) ? q.createdAt : Date.now(),
        Number.isFinite(q.updatedAt) ? q.updatedAt : Date.now(),
      );
      if (Number(res.changes) > 0) counts.queuedMessages += 1;
    }

    for (const r of parsed.removedSessions) {
      if (!r || typeof r.id !== "string") continue;
      const res = insertRemoved.run(r.id, Number.isFinite(r.ts) ? r.ts : Date.now());
      if (Number(res.changes) > 0) counts.removedSessions += 1;
    }

    for (const d of parsed.driverState) {
      if (!d || typeof d.sessionId !== "string" || typeof d.key !== "string" || typeof d.value !== "string") continue;
      // Do not copy stale event-log read cursors onto a fresh DB with empty events; keep user overrides & markers.
      // `imported` and `compacted-seq` describe the lost event log: kept, the hub would take the history as
      // already materialized and never re-import it, leaving the restored session with an empty timeline.
      if (EVENT_LOG_DRIVER_STATE_KEYS.has(d.key)) continue;
      const res = insertDriverState.run(d.sessionId, d.key, d.value);
      if (Number(res.changes) > 0) counts.driverState += 1;
    }

    for (const a of parsed.agentState) {
      if (!a || typeof a.agent !== "string" || typeof a.key !== "string" || typeof a.value !== "string") continue;
      const res = insertAgentState.run(a.agent, a.key, a.value);
      if (Number(res.changes) > 0) counts.agentState += 1;
    }

    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    log?.(`[store] metadata backup restore failed: ${error instanceof Error ? error.message : String(error)}`);
    return empty;
  }

  counts.restored =
    counts.sessions +
      counts.worktrees +
      counts.queuedMessages +
      counts.removedSessions +
      counts.driverState +
      counts.agentState >
    0;

  if (counts.restored) {
    log?.(
      `[store] restored metadata backup after corruption recovery ` +
        `(sessions=${counts.sessions}, worktrees=${counts.worktrees}, queued=${counts.queuedMessages}, removed=${counts.removedSessions})`,
    );
  }
  return counts;
}
