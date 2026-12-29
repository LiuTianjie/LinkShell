import { trimViewForSnapshot, type ClientSnapshot, type SnapshotStorage } from "@linkshell/client-core";
import { Platform } from "react-native";

const SNAPSHOT_DB_NAME = "linkshell-snapshots.db";

/** Cap individual serialized SessionViews so huge tool outputs never bloat startup hydration. */
const MAX_VIEW_JSON_CHARS = 512 * 1024;
/** Progressive tail windows tried when a heavy session exceeds `MAX_VIEW_JSON_CHARS`. */
const HEAVY_VIEW_TAIL_WINDOWS = [60, 24, 10] as const;
/** Retain snapshots for at most the 8 most recently used computers. */
const MAX_CACHED_COMPUTERS = 8;

function serializeBoundedView(view: ClientSnapshot["views"][number]): string | undefined {
  const json = JSON.stringify(view);
  if (json.length <= MAX_VIEW_JSON_CHARS) return json;
  if (view.items.length <= 1) return undefined;
  for (const cap of HEAVY_VIEW_TAIL_WINDOWS) {
    if (view.items.length <= cap) continue;
    const trimmed = trimViewForSnapshot(view, cap);
    const candidate = JSON.stringify(trimmed);
    if (candidate.length <= MAX_VIEW_JSON_CHARS) return candidate;
  }
  return undefined;
}

export interface SnapshotSQLiteDatabase {
  execSync(source: string): void;
  runSync(source: string, ...params: (string | number | null)[]): unknown;
  getAllSync<T>(source: string, ...params: (string | number | null)[]): T[];
  withTransactionSync?(task: () => void): void;
}

function defaultOpenDatabase(): SnapshotSQLiteDatabase | null {
  if (Platform.OS === "web") return null;
  try {
    const sqlite = require("expo-sqlite") as typeof import("expo-sqlite");
    if (typeof sqlite.openDatabaseSync !== "function") return null;
    return sqlite.openDatabaseSync(SNAPSHOT_DB_NAME);
  } catch {
    return null;
  }
}

interface SerializedSnapshotRecord {
  machineJson: string | null;
  sessionsJson: string;
  nextBefore: number | null;
  nextBeforeId: string | null;
  projectsJson: string;
  views: { sessionId: string; json: string }[];
  savedAt: number;
}

interface WrittenViewMeta {
  ref: ClientSnapshot["views"][number];
  ord: number;
  skipped: boolean;
}

function parseSnapshotRecord(record: SerializedSnapshotRecord): ClientSnapshot | undefined {
  try {
    const sessions = JSON.parse(record.sessionsJson) as ClientSnapshot["sessions"];
    const projects = JSON.parse(record.projectsJson) as ClientSnapshot["projects"];
    if (!Array.isArray(sessions) || !Array.isArray(projects)) return undefined;
    let machine: ClientSnapshot["machine"];
    if (record.machineJson) {
      try {
        const parsed = JSON.parse(record.machineJson) as ClientSnapshot["machine"];
        if (parsed && typeof parsed === "object" && !parsed.locked) machine = parsed;
      } catch {
        // Ignore corrupt machine metadata without losing cached sessions.
      }
    }
    const views: ClientSnapshot["views"] = [];
    for (const entry of record.views) {
      try {
        const parsed = JSON.parse(entry.json) as ClientSnapshot["views"][number];
        if (parsed && typeof parsed.sessionId === "string" && Array.isArray(parsed.items)) {
          views.push(parsed);
        }
      } catch {
        // Skip one corrupt view entry cleanly.
      }
    }
    return {
      ...(machine ? { machine } : {}),
      sessions,
      ...(typeof record.nextBefore === "number" && Number.isFinite(record.nextBefore) ? { sessionsNextBefore: record.nextBefore } : {}),
      ...(typeof record.nextBeforeId === "string" && record.nextBeforeId ? { sessionsNextBeforeId: record.nextBeforeId } : {}),
      projects,
      views,
      savedAt: record.savedAt,
    };
  } catch {
    return undefined;
  }
}

interface SyncSnapshotStorage extends SnapshotStorage {
  load(key: string): ClientSnapshot | undefined;
  save(key: string, snapshot: ClientSnapshot): void;
  clear(key: string): void;
}

/**
 * Synchronous local SQLite snapshot cache for instant 0ms cold-start hydration of sessions,
 * projects, machine capabilities, and recent conversation timelines, falling back cleanly to
 * memory ONLY when native SQLite is unavailable.
 */
export function createSnapshotStorage(openDb: () => SnapshotSQLiteDatabase | null = defaultOpenDatabase): SyncSnapshotStorage {
  let db: SnapshotSQLiteDatabase | undefined;
  // Used ONLY when SQLite is unavailable so normal runs never pin ~48 MB of cloned snapshots in RAM.
  const memory = new Map<string, SerializedSnapshotRecord>();
  // Tracks immutable `SessionView` refs already committed to SQLite per computer so trailing-debounce
  // saves only serialize and upsert views that actually changed.
  const writtenViews = new Map<string, Map<string, WrittenViewMeta>>();

  const getDb = (): SnapshotSQLiteDatabase | null => {
    if (db !== undefined) return db;
    try {
      const opened = openDb();
      if (!opened) return null;
      opened.execSync(
        `CREATE TABLE IF NOT EXISTS computer_snapshots (
          computer_key TEXT PRIMARY KEY NOT NULL,
          machine_json TEXT,
          sessions_json TEXT NOT NULL,
          next_before INTEGER,
          next_before_id TEXT,
          projects_json TEXT NOT NULL,
          saved_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS computer_view_snapshots (
          computer_key TEXT NOT NULL,
          session_id TEXT NOT NULL,
          ord INTEGER NOT NULL DEFAULT 0,
          view_json TEXT NOT NULL,
          PRIMARY KEY (computer_key, session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_view_snapshots_ord
          ON computer_view_snapshots (computer_key, ord ASC);`,
      );
      db = opened;
      return db;
    } catch {
      db = undefined;
      return null;
    }
  };

  const runTx = (database: SnapshotSQLiteDatabase, work: () => void) => {
    if (database.withTransactionSync) {
      database.withTransactionSync(work);
      return;
    }
    database.execSync("BEGIN IMMEDIATE");
    try {
      work();
      database.execSync("COMMIT");
    } catch (error) {
      try {
        database.execSync("ROLLBACK");
      } catch {}
      throw error;
    }
  };

  const storeInMemoryFallback = (
    key: string,
    machineJson: string | null,
    sessionsJson: string,
    nextBefore: number | null,
    nextBeforeId: string | null,
    projectsJson: string,
    views: { sessionId: string; json: string }[],
    savedAt: number,
  ) => {
    memory.delete(key);
    memory.set(key, { machineJson, sessionsJson, nextBefore, nextBeforeId, projectsJson, views, savedAt });
    while (memory.size > MAX_CACHED_COMPUTERS) {
      const oldest = memory.keys().next().value as string | undefined;
      if (!oldest || oldest === key) break;
      memory.delete(oldest);
    }
  };

  return {
    load(key: string): ClientSnapshot | undefined {
      if (!key || key === "none") return undefined;
      const database = getDb();
      if (database) {
        try {
          const rows = database.getAllSync<{
            machine_json: string | null;
            sessions_json: string;
            next_before: number | null;
            next_before_id: string | null;
            projects_json: string;
            saved_at: number;
          }>(
            "SELECT machine_json, sessions_json, next_before, next_before_id, projects_json, saved_at FROM computer_snapshots WHERE computer_key = ? LIMIT 1",
            key,
          );
          const head = rows[0];
          if (!head) return undefined;
          const sessions = JSON.parse(head.sessions_json) as ClientSnapshot["sessions"];
          const projects = JSON.parse(head.projects_json) as ClientSnapshot["projects"];
          if (!Array.isArray(sessions) || !Array.isArray(projects)) return undefined;
          let machine: ClientSnapshot["machine"];
          if (typeof head.machine_json === "string" && head.machine_json) {
            try {
              const parsed = JSON.parse(head.machine_json) as ClientSnapshot["machine"];
              if (parsed && typeof parsed === "object" && !parsed.locked) machine = parsed;
            } catch {
              // Ignore corrupt machine metadata without losing cached sessions.
            }
          }
          const viewRows = database.getAllSync<{ view_json: string }>(
            "SELECT view_json FROM computer_view_snapshots WHERE computer_key = ? ORDER BY ord ASC",
            key,
          );
          const views: ClientSnapshot["views"] = [];
          for (const row of viewRows) {
            if (typeof row.view_json !== "string" || !row.view_json) continue;
            try {
              const parsed = JSON.parse(row.view_json) as ClientSnapshot["views"][number];
              if (parsed && typeof parsed.sessionId === "string" && Array.isArray(parsed.items)) {
                views.push(parsed);
              }
            } catch {
              // Skip one corrupt view row cleanly.
            }
          }
          memory.delete(key);
          return {
            ...(machine ? { machine } : {}),
            sessions,
            ...(typeof head.next_before === "number" && Number.isFinite(head.next_before) ? { sessionsNextBefore: head.next_before } : {}),
            ...(typeof head.next_before_id === "string" && head.next_before_id ? { sessionsNextBeforeId: head.next_before_id } : {}),
            projects,
            views,
            savedAt: typeof head.saved_at === "number" && Number.isFinite(head.saved_at) ? head.saved_at : Date.now(),
          };
        } catch {
          db = undefined;
          writtenViews.clear();
        }
      }
      const cached = memory.get(key);
      return cached ? parseSnapshotRecord(cached) : undefined;
    },

    save(key: string, snapshot: ClientSnapshot): void {
      if (!key || key === "none") return;
      if (snapshot.machine?.locked) return;
      const savedAt = typeof snapshot.savedAt === "number" && Number.isFinite(snapshot.savedAt) ? Math.trunc(snapshot.savedAt) : Date.now();
      const machine = snapshot.machine && !snapshot.machine.locked ? snapshot.machine : undefined;
      const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
      const projects = Array.isArray(snapshot.projects) ? snapshot.projects : [];
      const nextBefore = snapshot.sessionsNextBefore ?? null;
      const nextBeforeId = snapshot.sessionsNextBeforeId ?? null;
      const rawViews = Array.isArray(snapshot.views) ? snapshot.views : [];

      const machineJson = machine ? JSON.stringify(machine) : null;
      const sessionsJson = JSON.stringify(sessions);
      const projectsJson = JSON.stringify(projects);

      const database = getDb();
      if (!database) {
        const serializedViews: { sessionId: string; json: string }[] = [];
        for (const view of rawViews) {
          if (!view?.sessionId || !Array.isArray(view.items)) continue;
          try {
            const json = serializeBoundedView(view);
            if (json !== undefined) {
              serializedViews.push({ sessionId: view.sessionId, json });
            }
          } catch {
            // Skip unserializable view.
          }
        }
        storeInMemoryFallback(key, machineJson, sessionsJson, nextBefore, nextBeforeId, projectsJson, serializedViews, savedAt);
        return;
      }

      const prevViews = writtenViews.get(key);
      const nextMeta = new Map<string, WrittenViewMeta>();
      const upserts: { sessionId: string; ord: number; json: string }[] = [];
      const ordOnlyUpdates: { sessionId: string; ord: number }[] = [];
      const deletes: string[] = [];

      let ord = 0;
      for (const view of rawViews) {
        if (!view?.sessionId || !Array.isArray(view.items)) continue;
        const prev = prevViews?.get(view.sessionId);
        if (prev && prev.ref === view) {
          if (prev.skipped) {
            nextMeta.set(view.sessionId, prev);
          } else {
            if (prev.ord !== ord) ordOnlyUpdates.push({ sessionId: view.sessionId, ord });
            nextMeta.set(view.sessionId, { ref: view, ord, skipped: false });
            ord += 1;
          }
          continue;
        }
        try {
          const json = serializeBoundedView(view);
          if (json !== undefined) {
            upserts.push({ sessionId: view.sessionId, ord, json });
            nextMeta.set(view.sessionId, { ref: view, ord, skipped: false });
            ord += 1;
          } else {
            nextMeta.set(view.sessionId, { ref: view, ord: -1, skipped: true });
            if (prev && !prev.skipped) deletes.push(view.sessionId);
          }
        } catch {
          // Skip unserializable view.
        }
      }

      if (prevViews) {
        for (const [sessionId, prev] of prevViews) {
          if (!nextMeta.has(sessionId) && !prev.skipped) deletes.push(sessionId);
        }
      }

      try {
        runTx(database, () => {
          database.runSync(
            `INSERT OR REPLACE INTO computer_snapshots
              (computer_key, machine_json, sessions_json, next_before, next_before_id, projects_json, saved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            key,
            machineJson,
            sessionsJson,
            nextBefore,
            nextBeforeId,
            projectsJson,
            savedAt,
          );
          if (!prevViews) {
            database.runSync("DELETE FROM computer_view_snapshots WHERE computer_key = ?", key);
            for (const entry of upserts) {
              database.runSync(
                "INSERT INTO computer_view_snapshots (computer_key, session_id, ord, view_json) VALUES (?, ?, ?, ?)",
                key,
                entry.sessionId,
                entry.ord,
                entry.json,
              );
            }
          } else {
            for (const sessionId of deletes) {
              database.runSync(
                "DELETE FROM computer_view_snapshots WHERE computer_key = ? AND session_id = ?",
                key,
                sessionId,
              );
            }
            for (const entry of ordOnlyUpdates) {
              database.runSync(
                "UPDATE computer_view_snapshots SET ord = ? WHERE computer_key = ? AND session_id = ?",
                entry.ord,
                key,
                entry.sessionId,
              );
            }
            for (const entry of upserts) {
              database.runSync(
                "INSERT OR REPLACE INTO computer_view_snapshots (computer_key, session_id, ord, view_json) VALUES (?, ?, ?, ?)",
                key,
                entry.sessionId,
                entry.ord,
                entry.json,
              );
            }
          }
          const allKeys = database.getAllSync<{ computer_key: string }>(
            "SELECT computer_key FROM computer_snapshots ORDER BY saved_at DESC",
          );
          for (let i = MAX_CACHED_COMPUTERS; i < allKeys.length; i += 1) {
            const evictKey = allKeys[i]?.computer_key;
            if (!evictKey || evictKey === key) continue;
            database.runSync("DELETE FROM computer_snapshots WHERE computer_key = ?", evictKey);
            database.runSync("DELETE FROM computer_view_snapshots WHERE computer_key = ?", evictKey);
            writtenViews.delete(evictKey);
          }
        });
        writtenViews.set(key, nextMeta);
        memory.delete(key);
      } catch {
        db = undefined;
        writtenViews.clear();
        const serializedViews: { sessionId: string; json: string }[] = [];
        for (const view of rawViews) {
          if (!view?.sessionId || !Array.isArray(view.items)) continue;
          try {
            const json = serializeBoundedView(view);
            if (json !== undefined) serializedViews.push({ sessionId: view.sessionId, json });
          } catch {}
        }
        storeInMemoryFallback(key, machineJson, sessionsJson, nextBefore, nextBeforeId, projectsJson, serializedViews, savedAt);
      }
    },

    clear(key: string): void {
      if (!key || key === "none") return;
      memory.delete(key);
      writtenViews.delete(key);
      const database = getDb();
      if (!database) return;
      try {
        runTx(database, () => {
          database.runSync("DELETE FROM computer_snapshots WHERE computer_key = ?", key);
          database.runSync("DELETE FROM computer_view_snapshots WHERE computer_key = ?", key);
        });
      } catch {
        db = undefined;
        writtenViews.clear();
      }
    },
  };
}

export const snapshotStorage = createSnapshotStorage();
