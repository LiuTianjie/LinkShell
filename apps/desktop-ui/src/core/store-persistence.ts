import type {
  ClientSnapshot,
  ClientStoreOptions,
  OutboxItem,
  SnapshotStorage,
} from "@linkshell/client-core";
import { STORAGE_KEYS, readLocal, saveLocal } from "./storage";

const SNAPSHOT_DB_NAME = "linkshell.desktop.snapshots";
const SNAPSHOT_DB_VERSION = 1;
const SNAPSHOT_STORE_NAME = "snapshots";

type DesktopStorePersistence = Pick<
  ClientStoreOptions,
  "outboxStorage" | "outboxKey" | "snapshotStorage" | "snapshotKey"
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalizes persisted outbox entries, seamlessly accepting both canonical `OutboxItem`
 * records and legacy `{ id, sessionId, blocks, createdAt }` entries from older Desktop builds.
 */
function parseOutboxItems(raw: unknown): OutboxItem[] {
  if (!Array.isArray(raw)) return [];
  const items: OutboxItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const clientMessageId =
      typeof entry.clientMessageId === "string"
        ? entry.clientMessageId
        : typeof entry.id === "string"
          ? entry.id
          : undefined;
    const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : undefined;
    const content = Array.isArray(entry.content)
      ? entry.content
      : Array.isArray(entry.blocks)
        ? entry.blocks
        : undefined;
    const createdAt =
      typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
        ? entry.createdAt
        : Date.now();
    if (!clientMessageId || !sessionId || !content) continue;
    items.push({
      clientMessageId,
      sessionId,
      content: content as OutboxItem["content"],
      createdAt,
      ...(typeof entry.localAfterId === "string" ? { localAfterId: entry.localAfterId } : {}),
      ...(typeof entry.localAfterSeq === "number" && Number.isSafeInteger(entry.localAfterSeq) && entry.localAfterSeq >= 0
        ? { localAfterSeq: entry.localAfterSeq } : {}),
    });
  }
  return items;
}

function isValidClientSnapshot(value: unknown): value is ClientSnapshot {
  if (!isRecord(value)) return false;
  return (
    typeof value.savedAt === "number" &&
    Number.isFinite(value.savedAt) &&
    Array.isArray(value.sessions) &&
    Array.isArray(value.projects) &&
    Array.isArray(value.views)
  );
}

function createDesktopOutboxStorage(): NonNullable<ClientStoreOptions["outboxStorage"]> {
  return {
    load(key: string): OutboxItem[] {
      try {
        return parseOutboxItems(readLocal<unknown>(STORAGE_KEYS.outbox(key), []));
      } catch {
        return [];
      }
    },
    save(key: string, items: OutboxItem[]): void {
      try {
        saveLocal(STORAGE_KEYS.outbox(key), items.length > 0 ? items : undefined);
      } catch {
        // Persistence errors must never block sending or discarding messages.
      }
    },
  };
}

const memorySnapshots = new Map<string, ClientSnapshot>();
const dbPromises = new Map<string, Promise<IDBDatabase | undefined>>();

function openSnapshotDb(dbName: string): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined" || typeof indexedDB.open !== "function") {
    return Promise.resolve(undefined);
  }
  const cached = dbPromises.get(dbName);
  if (cached) return cached;

  const opening = new Promise<IDBDatabase | undefined>((resolve) => {
    try {
      const request = indexedDB.open(dbName, SNAPSHOT_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SNAPSHOT_STORE_NAME)) {
          db.createObjectStore(SNAPSHOT_STORE_NAME);
        }
      };
      request.onerror = () => {
        dbPromises.delete(dbName);
        resolve(undefined);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => {
          if (dbPromises.get(dbName) === opening) dbPromises.delete(dbName);
        };
        db.onversionchange = () => {
          db.close();
          if (dbPromises.get(dbName) === opening) dbPromises.delete(dbName);
        };
        resolve(db);
      };
    } catch {
      dbPromises.delete(dbName);
      resolve(undefined);
    }
  });
  dbPromises.set(dbName, opening);
  return opening;
}

function readSnapshotFromDb(
  db: IDBDatabase,
  key: string,
): Promise<ClientSnapshot | undefined> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SNAPSHOT_STORE_NAME, "readonly");
      const req = tx.objectStore(SNAPSHOT_STORE_NAME).get(key);
      req.onsuccess = () => {
        resolve(isValidClientSnapshot(req.result) ? req.result : undefined);
      };
      req.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function writeSnapshotToDb(
  db: IDBDatabase,
  key: string,
  snapshot: ClientSnapshot,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SNAPSHOT_STORE_NAME, "readwrite");
      tx.objectStore(SNAPSHOT_STORE_NAME).put(snapshot, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function deleteSnapshotFromDb(db: IDBDatabase, key: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SNAPSHOT_STORE_NAME, "readwrite");
      tx.objectStore(SNAPSHOT_STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

const MAX_PERSISTED_VIEW_ITEMS = 80;

function trimSnapshotForStorage(snapshot: ClientSnapshot): ClientSnapshot {
  const views = snapshot.views;
  if (!Array.isArray(views) || views.length === 0) return snapshot;
  let changed = false;
  const trimmedViews = views.map((view) => {
    if (!view || !Array.isArray(view.items) || view.items.length <= MAX_PERSISTED_VIEW_ITEMS) {
      return view;
    }
    changed = true;
    const kept = view.items.slice(-MAX_PERSISTED_VIEW_ITEMS);
    const index: Record<string, number> = {};
    for (let i = 0; i < kept.length; i += 1) {
      index[kept[i]!.id] = i;
    }
    return { ...view, items: kept, index };
  });
  return changed ? { ...snapshot, views: trimmedViews } : snapshot;
}

function scheduleIdleWrite(run: () => void): void {
  const win = typeof globalThis !== "undefined" ? (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number }) : undefined;
  if (typeof win?.requestIdleCallback === "function") {
    win.requestIdleCallback(run, { timeout: 1500 });
  } else {
    run();
  }
}

/**
 * IndexedDB-backed `SnapshotStorage` for 0ms Desktop/Web cold starts, with automatic
 * in-memory fallback when IndexedDB is unavailable (e.g. restricted browsing or unit tests).
 */
export function createIndexedDbSnapshotStorage(
  dbName = SNAPSHOT_DB_NAME,
): SnapshotStorage {
  const lastInputByKey = new Map<string, ClientSnapshot>();
  const pendingWrites = new Map<string, ClientSnapshot>();
  const scheduledKeys = new Set<string>();

  const flushKey = (key: string) => {
    scheduledKeys.delete(key);
    const latest = pendingWrites.get(key);
    pendingWrites.delete(key);
    if (!latest) return;
    void openSnapshotDb(dbName).then((db) => {
      if (db) void writeSnapshotToDb(db, key, latest);
    });
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      for (const key of [...pendingWrites.keys()]) {
        flushKey(key);
      }
    });
  }

  return {
    async load(key: string): Promise<ClientSnapshot | undefined> {
      const db = await openSnapshotDb(dbName);
      if (db) {
        const stored = await readSnapshotFromDb(db, key);
        if (stored) {
          memorySnapshots.set(key, stored);
          return stored;
        }
      }
      return memorySnapshots.get(key);
    },
    save(key: string, snapshot: ClientSnapshot): void {
      if (lastInputByKey.get(key) === snapshot || memorySnapshots.get(key) === snapshot) return;
      lastInputByKey.set(key, snapshot);
      const trimmed = trimSnapshotForStorage(snapshot);
      memorySnapshots.set(key, trimmed);
      pendingWrites.set(key, trimmed);
      if (scheduledKeys.has(key)) return;
      scheduledKeys.add(key);
      scheduleIdleWrite(() => flushKey(key));
    },
    clear(key: string): void {
      lastInputByKey.delete(key);
      pendingWrites.delete(key);
      memorySnapshots.delete(key);
      void openSnapshotDb(dbName).then((db) => {
        if (db) void deleteSnapshotFromDb(db, key);
      });
    },
  };
}

const sharedOutboxStorage = createDesktopOutboxStorage();
const sharedSnapshotStorage = createIndexedDbSnapshotStorage();

/**
 * Returns durable `outboxStorage` (sidecar/localStorage) + `snapshotStorage` (IndexedDB)
 * options ready to spread into `createClientStore(link, { ...createDesktopStorePersistence(computer.key) })`.
 */
export function createDesktopStorePersistence(
  computerKey: string,
): DesktopStorePersistence {
  return {
    outboxStorage: sharedOutboxStorage,
    outboxKey: computerKey,
    snapshotStorage: sharedSnapshotStorage,
    snapshotKey: computerKey,
  };
}

/** Clears both persisted outbox and cached snapshot for a forgotten or reset computer. */
export async function clearDesktopStorePersistence(computerKey: string): Promise<void> {
  sharedOutboxStorage.save(computerKey, []);
  memorySnapshots.delete(computerKey);
  const db = await openSnapshotDb(SNAPSHOT_DB_NAME);
  if (db) {
    await deleteSnapshotFromDb(db, computerKey);
  }
}

/** Test-only helper to clear in-memory snapshot caches and cached DB handles between specs. */
export function resetDesktopStorePersistenceForTests(): void {
  memorySnapshots.clear();
  for (const promise of dbPromises.values()) {
    void promise.then((db) => db?.close());
  }
  dbPromises.clear();
}
