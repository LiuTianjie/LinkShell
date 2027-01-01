import type { ClientSnapshot } from "@linkshell/client-core";
import { emptyView } from "@linkshell/client-core";
import { describe, expect, it, vi } from "vitest";

import { memoryStore } from "./memory-store";
import { createSnapshotStorage } from "../src/lib/snapshot-db";

describe("snapshot-db synchronous MMKV cache", () => {
  const sampleSnapshot = (savedAt = 1000): ClientSnapshot => ({
    machine: {
      machineId: "m-1",
      hostname: "Studio Mac",
      home: "/Users/dev",
      platform: "darwin",
      hostVersion: "2.0.0",
      agents: [],
    },
    sessions: [
      {
        id: "codex:1",
        nativeId: "1",
        agent: "codex",
        title: "Refactor auth",
        cwd: "/Users/dev/app",
        state: "idle",
        pendingPermissions: 0,
        createdAt: 10,
        updatedAt: 20,
        lastSeq: 5,
        archived: false,
      },
    ],
    sessionsNextBefore: 20,
    sessionsNextBeforeId: "codex:1",
    projects: [{ cwd: "/Users/dev/app", name: "app", sessionCount: 1, lastActiveAt: 20 }],
    views: [
      {
        ...emptyView("codex:1"),
        lastSeq: 5,
        items: [{ kind: "agent", id: "a1", text: "Done!", streaming: false, ts: 20 }],
        index: { a1: 0 },
      },
    ],
    savedAt,
  });

  it("persists and reloads snapshots across instances, preserving view order and skipping oversized views", () => {
    const db = memoryStore();
    const storeA = createSnapshotStorage(() => db);
    const snap = sampleSnapshot(500);
    const hugeView = {
      ...emptyView("codex:huge"),
      lastSeq: 9,
      items: [{ kind: "agent" as const, id: "big", text: "x".repeat(600 * 1024), streaming: false, ts: 30 }],
      index: { big: 0 },
    };
    storeA.save("wss://gw#mac-1", { ...snap, views: [...snap.views, hugeView] });

    const storeB = createSnapshotStorage(() => db);
    const loaded = storeB.load("wss://gw#mac-1");
    expect(loaded).toBeDefined();
    expect(loaded?.machine?.home).toBe("/Users/dev");
    expect(loaded?.sessions).toHaveLength(1);
    expect(loaded?.projects).toHaveLength(1);
    expect(loaded?.sessionsNextBefore).toBe(20);
    // Normal view kept; >512 KB view skipped without failing the snapshot save!
    expect(loaded?.views.map((v) => v.sessionId)).toEqual(["codex:1"]);
  });

  it("keeps unopened histories across a cold start and later incremental saves", () => {
    const db = memoryStore();
    const snap = sampleSnapshot();
    const other = { ...snap.views[0]!, sessionId: "claude:two:parts" };
    createSnapshotStorage(() => db).save("mac", { ...snap, views: [...snap.views, other] });
    const storage = createSnapshotStorage(() => db);
    const reads = vi.spyOn(db, "getString");
    const head = storage.loadHead("mac")!;
    expect(reads.mock.calls).toEqual([["head:mac"]]);
    expect(head.deferredViewIds).toEqual(["codex:1", other.sessionId]);
    storage.save("mac", head);
    const opened = storage.loadView("mac", "codex:1")!;
    expect(opened.lastSeq).toBe(5);
    storage.save("mac", { ...head, deferredViewIds: [other.sessionId], views: [{ ...opened, lastSeq: 6 }] });
    expect(storage.loadView("mac", other.sessionId)).toEqual(other);
    expect(storage.loadView("mac", "codex:1")?.lastSeq).toBe(6);
    storage.clear("mac");
    expect(storage.loadView("mac", other.sessionId)).toBeUndefined();
  });

  it("refuses to persist locked computers, clears cleanly, and bounds total cached computers to 8", () => {
    const db = memoryStore();
    const storage = createSnapshotStorage(() => db);

    storage.save("locked-mac", {
      ...sampleSnapshot(100),
      machine: { ...sampleSnapshot().machine!, locked: true },
    });
    expect(storage.load("locked-mac")).toBeUndefined();

    for (let i = 1; i <= 10; i += 1) {
      storage.save(`mac-${i}`, sampleSnapshot(i * 100));
    }
    expect(storage.load("mac-1")).toBeUndefined();
    expect(storage.load("mac-2")).toBeUndefined();
    expect(storage.load("mac-3")).toBeDefined();
    expect(storage.load("mac-10")).toBeDefined();

    storage.clear("mac-10");
    expect(storage.load("mac-10")).toBeUndefined();
  });

  it("performs incremental MMKV view updates without double JSON serialization or resident memory clones", () => {
    const db = memoryStore();
    const storage = createSnapshotStorage(() => db, () => []);
    const viewA = {
      ...emptyView("s-a"),
      lastSeq: 1,
      items: [{ kind: "agent" as const, id: "a1", text: "Alpha", streaming: false, ts: 10 }],
      index: { a1: 0 },
    };
    const viewB = {
      ...emptyView("s-b"),
      lastSeq: 2,
      items: [{ kind: "agent" as const, id: "b1", text: "Beta", streaming: false, ts: 20 }],
      index: { b1: 0 },
    };
    const base = sampleSnapshot(1000);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    storage.save("mac-inc", { ...base, views: [viewA, viewB] });
    expect(stringifySpy).toHaveBeenCalledWith(viewA);
    expect(stringifySpy).toHaveBeenCalledWith(viewB);
    stringifySpy.mockClear();

    // Second save: viewA unchanged (same immutable ref), viewB updated, order swapped -> only viewB stringified!
    const viewB2 = {
      ...viewB,
      lastSeq: 3,
      items: [{ kind: "agent" as const, id: "b1", text: "Beta updated", streaming: false, ts: 25 }],
    };
    storage.save("mac-inc", { ...base, savedAt: 2000, views: [viewB2, viewA] });
    expect(stringifySpy).not.toHaveBeenCalledWith(viewA);
    expect(stringifySpy).toHaveBeenCalledWith(viewB2);
    stringifySpy.mockRestore();

    const reloaded = storage.load("mac-inc");
    expect(reloaded?.views.map((v) => v.sessionId)).toEqual(["s-b", "s-a"]);
    expect(reloaded?.views[0]?.items[0]).toMatchObject({ text: "Beta updated" });

    for (const key of db.getAllKeys()) db.remove(key);
    expect(storage.load("mac-inc")).toBeUndefined();
  });

  it("keeps the previous snapshot readable when the head write fails", () => {
    const db = memoryStore();
    const snap = sampleSnapshot();
    const storage = createSnapshotStorage(() => db);
    storage.save("mac", snap);
    const set = db.set;
    db.set = (key, value) => {
      if (key.startsWith("head:")) throw new Error("disk full");
      set(key, value);
    };
    createSnapshotStorage(() => db).save("mac", { ...snap, views: [emptyView("codex:1")] });
    expect(storage.load("mac")).toEqual(snap);
  });
});
