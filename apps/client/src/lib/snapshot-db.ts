import { trimViewForSnapshot, type ClientSnapshot, type SnapshotStorage } from "@linkshell/client-core";
import { openStore, readLegacy, type ReadLegacy, type StringStore } from "./mmkv";

/** Cap individual serialized SessionViews so huge tool outputs never bloat startup hydration. */
const MAX_VIEW_JSON_CHARS = 512 * 1024;
/** Progressive tail windows tried when a heavy session exceeds `MAX_VIEW_JSON_CHARS`. */
const HEAVY_VIEW_TAIL_WINDOWS = [60, 24, 10] as const;
/** Retain snapshots for at most the 8 most recently used computers. */
const MAX_CACHED_COMPUTERS = 8;

function serializeBoundedView(view: ClientSnapshot["views"][number]): string | undefined {
  // Text alone is a lower bound, including large responses that cannot fit
  // even before escaping. Avoid allocating their complete JSON string.
  const fits = (candidate: SessionView) => {
    let chars = 0;
    for (const item of candidate.items) {
      if (item.kind === "agent" || item.kind === "thought") chars += item.text.length;
      if (item.kind === "tool") chars += item.output?.length ?? 0;
      if (chars > MAX_VIEW_JSON_CHARS) return undefined;
    }
    const json = JSON.stringify(candidate);
    return json.length <= MAX_VIEW_JSON_CHARS ? json : undefined;
  };
  const json = fits(view);
  if (json !== undefined) return json;
  if (view.items.length <= 1) return undefined;
  for (const cap of HEAVY_VIEW_TAIL_WINDOWS) {
    if (view.items.length <= cap) continue;
    const trimmed = trimViewForSnapshot(view, cap);
    const candidate = fits(trimmed);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

type SessionView = ClientSnapshot["views"][number];
type Head = Omit<ClientSnapshot, "views"> & { slots: string[] };

function parse<T>(json?: string): T | undefined {
  if (!json) return undefined;
  try { return JSON.parse(json) as T; } catch { return undefined; }
}

function validView(view?: SessionView): view is SessionView {
  return !!view && typeof view.sessionId === "string" && !!view.sessionId && Array.isArray(view.items);
}

function importSnapshot(key: string, legacy: ReadLegacy): ClientSnapshot | undefined {
  const row = legacy("snapshot", key)[0];
  if (!row) return undefined;
  const [info, list, before, beforeId, groups, time] = row;
  const machine = parse<ClientSnapshot["machine"]>(info);
  const sessions = parse<ClientSnapshot["sessions"]>(list);
  const projects = parse<ClientSnapshot["projects"]>(groups);
  if (machine?.locked || !Array.isArray(sessions) || !Array.isArray(projects)) return undefined;
  return {
    machine, sessions, projects,
    ...(before && Number.isFinite(Number(before)) ? { sessionsNextBefore: Number(before) } : {}),
    ...(beforeId ? { sessionsNextBeforeId: beforeId } : {}),
    savedAt: Number(time) || Date.now(),
    views: legacy("views", key).map(([json]) => parse<SessionView>(json)).filter(validView),
  };
}

interface SyncSnapshotStorage extends SnapshotStorage {
  load(key: string): ClientSnapshot | undefined;
  loadHead(key: string): ClientSnapshot | undefined;
  loadView(key: string, id: string): SessionView | undefined;
  save(key: string, snapshot: ClientSnapshot): void;
  clear(key: string): void;
}

const prefix = (key: string) => `view:${key.length}:${key}:`;

export function createSnapshotStorage(
  open = () => openStore("snapshot"),
  legacy: ReadLegacy = readLegacy,
): SyncSnapshotStorage {
  let store: StringStore | undefined;
  const written = new Map<string, Map<string, { ref?: SessionView; slot?: string }>>();

  function clear(key: string) {
    if (!key || key === "none") return;
    written.delete(key);
    try {
      const db = store ??= open();
      // A cleared or evicted computer must never be restored from its old file.
      db.set(`head:${key}`, "");
      for (const name of db.getAllKeys()) if (name.startsWith(prefix(key))) db.remove(name);
    } catch {
      store = undefined;
    }
  }

  function prune(db: StringStore) {
    const heads = db.getAllKeys().filter((name) => name.startsWith("head:")).flatMap((name) => {
      const head = parse<Head>(db.getString(name));
      return head ? [{ key: name.slice(5), time: head.savedAt }] : [];
    });
    heads.sort((a, b) => b.time - a.time);
    for (const entry of heads.slice(MAX_CACHED_COMPUTERS)) clear(entry.key);
  }

  function save(key: string, snapshot: ClientSnapshot) {
    if (!key || key === "none" || snapshot.machine?.locked) return;
    try {
      const db = store ??= open();
      const name = `head:${key}`;
      const prev = written.get(key);
      const base = prefix(key);
      const active = prev ? undefined : new Set(parse<Head>(db.getString(name))?.slots);
      const next = new Map<string, { ref?: SessionView; slot?: string }>();
      const slots: string[] = [];
      for (const id of snapshot.deferredViewIds ?? []) {
        const first = `${base}0:${id}`;
        const second = `${base}1:${id}`;
        const slot = prev?.get(id)?.slot ?? (active?.has(first) ? first : active?.has(second) ? second : undefined);
        if (!slot || next.has(id)) continue;
        next.set(id, { slot });
        slots.push(slot);
      }
      for (const view of snapshot.views) {
        if (!validView(view) || next.has(view.sessionId)) continue;
        const id = view.sessionId;
        const old = prev?.get(id);
        let slot = old?.slot;
        if (old?.ref !== view) {
          let json: string | undefined;
          try { json = serializeBoundedView(view); } catch { /* Omit unserializable views. */ }
          // Stage changes in the inactive slot. A failed write leaves every
          // view referenced by the previous head intact, even after a restart.
          const first = `${base}0:${id}`;
          slot = undefined;
          if (json !== undefined) {
            slot = old?.slot === first || active?.has(first) ? `${base}1:${id}` : first;
            db.set(slot, json);
          }
        }
        next.set(id, { ref: view, slot });
        if (slot) slots.push(slot);
      }
      const { views: _, deferredViewIds: _deferred, ...metadata } = snapshot;
      const head: Head = { ...metadata, slots };
      db.set(name, JSON.stringify(head));
      written.set(key, next);
      const keep = new Set(slots);
      if (prev) {
        for (const { slot } of prev.values()) {
          if (slot && !keep.has(slot)) db.remove(slot);
        }
      } else {
        // First save also collects slots left behind by an interrupted write.
        for (const entry of db.getAllKeys()) {
          if (entry.startsWith(base) && !keep.has(entry)) db.remove(entry);
        }
        prune(db);
      }
    } catch {
      written.delete(key);
      store = undefined;
    }
  }

  function read(key: string, headOnly: boolean): ClientSnapshot | undefined {
    if (!key || key === "none") return undefined;
    try {
      const db = store ??= open();
      const name = `head:${key}`;
      const json = db.getString(name);
      if (json === undefined) {
        const snapshot = importSnapshot(key, legacy);
        if (snapshot) save(key, snapshot);
        else db.set(name, "");
        return snapshot;
      }
      const head = parse<Head>(json);
      if (!head || head.machine?.locked || !Array.isArray(head.sessions) || !Array.isArray(head.projects) || !Array.isArray(head.slots)) return undefined;
      const { slots, ...metadata } = head;
      const base = prefix(key);
      const valid = slots.filter((slot) => typeof slot === "string" && (slot.startsWith(base + "0:") || slot.startsWith(base + "1:")));
      if (headOnly) return { ...metadata, views: [], deferredViewIds: valid.map((slot) => slot.slice(base.length + 2)) };
      const views = valid
        .map((slot) => parse<SessionView>(db.getString(slot))).filter(validView);
      return { ...metadata, views };
    } catch {
      store = undefined;
      return undefined;
    }
  }

  return {
    load: (key) => read(key, false),
    loadHead: (key) => read(key, true),
    loadView(key, id) {
      if (!key || key === "none" || !id) return undefined;
      const db = store ??= open();
      const base = prefix(key);
      const head = parse<Head>(db.getString(`head:${key}`));
      if (head?.machine?.locked || !Array.isArray(head?.slots)) return undefined;
      const slot = head.slots.find((name) => name === `${base}0:${id}` || name === `${base}1:${id}`);
      const view = slot ? parse<SessionView>(db.getString(slot)) : undefined;
      return validView(view) && view.sessionId === id ? view : undefined;
    },
    save,
    clear,
  };
}

export const snapshotStorage = createSnapshotStorage();
