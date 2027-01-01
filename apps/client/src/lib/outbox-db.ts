import type { OutboxItem } from "@linkshell/client-core";
import { openStore, readLegacy, type ReadLegacy, type StringStore } from "./mmkv";

interface OutboxStorage {
  load(key: string): OutboxItem[];
  save(key: string, items: OutboxItem[]): void;
  clear(key: string): void;
  clearAll(): void;
}

function valid(item: OutboxItem): boolean {
  return Boolean(item?.clientMessageId && item.sessionId && Array.isArray(item.content));
}

function decode(json: string): OutboxItem[] {
  try {
    const items = JSON.parse(json);
    return Array.isArray(items) ? items.filter(valid) : [];
  } catch {
    return [];
  }
}

function importItems(rows: string[][]): OutboxItem[] {
  const items: OutboxItem[] = [];
  for (const [clientMessageId, sessionId, json, time] of rows) {
    if (!clientMessageId || !sessionId || !json) continue;
    try {
      const content = JSON.parse(json);
      if (Array.isArray(content)) {
        items.push({ clientMessageId, sessionId, content, createdAt: Number.isFinite(Number(time)) ? Number(time) : Date.now() });
      }
    } catch {
      // A corrupt attachment must not discard other pending messages.
    }
  }
  return items;
}

// One value per computer publishes the entire queue, including order and
// attachments, in a single write. An empty queue also prevents re-import.
export function createOutboxStorage(
  open = () => openStore("outbox"),
  legacy: ReadLegacy = readLegacy,
): OutboxStorage {
  let store: StringStore | undefined;
  const pending = new Map<string, string>();
  let clearing = false;

  function database() {
    const db = store ??= open();
    if (clearing) {
      db.set("ignore-legacy", "1");
      for (const key of db.getAllKeys()) if (key.startsWith("queue:")) db.remove(key);
      clearing = false;
    }
    return db;
  }

  function write(key: string, json: string) {
    try {
      database().set(key, json);
      pending.delete(key);
    } catch {
      store = undefined;
      pending.set(key, json);
    }
  }

  return {
    load(key) {
      if (!key || key === "none") return [];
      const name = `queue:${key}`;
      const unsaved = pending.get(name);
      if (unsaved !== undefined) {
        write(name, unsaved);
        return decode(unsaved);
      }
      try {
        const db = database();
        const json = db.getString(name);
        if (json !== undefined) return decode(json);
        if (db.contains("ignore-legacy")) return [];
        const items = importItems(legacy("outbox", key));
        write(name, JSON.stringify(items));
        return items;
      } catch {
        store = undefined;
        return [];
      }
    },
    save(key, items) {
      if (key && key !== "none") write(`queue:${key}`, JSON.stringify(items.filter(valid)));
    },
    clear(key) {
      if (key && key !== "none") write(`queue:${key}`, "[]");
    },
    clearAll() {
      pending.clear();
      clearing = true;
      try { database(); } catch { store = undefined; }
    },
  };
}

export const outboxStorage = createOutboxStorage();
