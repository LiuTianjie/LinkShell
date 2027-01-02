import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentDriver, DriverHost, HistoryItem } from "../src/drivers/types.js";
import type { DriverBehavior } from "../src/drivers/behavior.js";
import { startHost, type RunningHost } from "../src/host.js";
import { SessionHub } from "../src/hub.js";
import { connectHost } from "../src/rpc/client.js";
import { HostStore, type StoreRuntimeError } from "../src/store.js";

const tempDirs: string[] = [];

/** A driver with one session whose native history is one exchange; counts how often the hub reads it. */
class HistoryDriver implements AgentDriver {
  readonly id = "fake";
  readonly label = "Fake";
  readonly tier = "multi_client" as const;
  readonly behavior: DriverBehavior = { desktop: "multi_client", history: "native-snapshot", turnCompletion: "native-events", busyInput: "queue", fork: "context", detach: "local-only" };
  readonly capabilities = { interrupt: true, steer: false, permissions: true, images: false, fork: false, models: false, modes: false };
  attaches = 0;
  host!: DriverHost;
  constructor(private readonly cwd: string) {}
  async start(host: DriverHost) {
    this.host = host;
    return { installed: true, version: "1.0" };
  }
  async stop() {}
  status() {
    return { installed: true, version: "1.0" };
  }
  async listSessions() {
    return [{ nativeId: "s1", cwd: this.cwd, createdAt: 1000, updatedAt: 2000 }];
  }
  async createSession(options: { cwd: string }) {
    return { nativeId: "new", cwd: options.cwd, createdAt: 2, updatedAt: 2 };
  }
  async attach(): Promise<HistoryItem[]> {
    this.attaches += 1;
    return [
      { itemId: "u1", ts: 1100, updates: [{ sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "question" } }] },
      { itemId: "a1", ts: 1200, updates: [{ sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "answer" } }] },
    ];
  }
  async detach() {}
  async prompt() {
    return "started" as const;
  }
  async cancel() {}
  async respondPermission() {}
}

function makeTempDir(prefix = "linkshell-resilience-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite resilience: isolated terminals.db, metadata backup restore, worker search, and local dbStats RPC", () => {
  it("stores terminals in isolated terminals.db, enforces synchronous=FULL on state.db, and isolates terminal corruption from sessions", () => {
    const dir = makeTempDir();
    const stateDbPath = join(dir, "state.db");
    const terminalsDbPath = join(dir, "terminals.db");

    const store = new HostStore(stateDbPath);
    try {
      const rawState = (store as unknown as { db: DatabaseSync }).db;
      const syncMode = Number((rawState.prepare("PRAGMA synchronous").get() as { synchronous?: number } | undefined)?.synchronous ?? -1);
      // 2 = FULL in SQLite PRAGMA synchronous
      expect(syncMode).toBe(2);

      store.upsertSession({
        id: "codex:safe-1",
        agent: "codex",
        nativeId: "safe-1",
        cwd: dir,
        title: "Original title",
        createdAt: 1000,
        updatedAt: 2000,
      });
      store.patchSession("codex:safe-1", { customTitle: "Custom Important Title" });

      store.saveTerminal({
        id: "term-1",
        cwd: dir,
        title: "zsh",
        cols: 80,
        rows: 24,
        createdAt: 1000,
        activeAt: 2000,
        exitCode: null,
        ended: false,
        buffer: "",
      });
      store.appendTerminalFrame("term-1", 1, 80, 24, "hello terminal");
      store.saveTerminalSnapshot("term-1", { frame: 1, cols: 80, rows: 24, data: "snap" });
    } finally {
      store.close();
    }

    expect(existsSync(terminalsDbPath)).toBe(true);
    // Verify state.db terminals tables stayed empty (all writes went to terminals.db).
    const rawCheck = new DatabaseSync(stateDbPath, { readOnly: true });
    try {
      const termRows = rawCheck.prepare("SELECT COUNT(*) AS n FROM terminals").get() as { n: number };
      expect(termRows.n).toBe(0);
    } finally {
      rawCheck.close();
    }

    // Corrupt ONLY terminals.db — state.db must remain completely intact!
    writeFileSync(terminalsDbPath, "corrupted-terminal-database-bytes");
    const logs: string[] = [];
    const reopened = new HostStore(stateDbPath, { log: (m) => logs.push(m) });
    try {
      expect(reopened.recoveredFromCorruption).toBe(false);
      expect(reopened.terminals.recoveredFromCorruption).toBe(true);
      expect(reopened.terminals.quarantinedPath).toBeTruthy();
      expect(existsSync(reopened.terminals.quarantinedPath!)).toBe(true);

      // Sessions in state.db are 100% untouched.
      expect(reopened.getSession("codex:safe-1")?.title).toBe("Custom Important Title");
      // Fresh terminals.db is immediately usable.
      expect(reopened.listTerminals()).toEqual([]);
      reopened.saveTerminal({
        id: "term-2",
        cwd: dir,
        title: "bash",
        cols: 100,
        rows: 30,
        createdAt: 3000,
        activeAt: 3000,
        exitCode: null,
        ended: false,
        buffer: "",
      });
      expect(reopened.listTerminals().map((t) => t.id)).toEqual(["term-2"]);
    } finally {
      reopened.close();
    }
  });

  it("migrates legacy terminal records from state.db into terminals.db once while preserving empty legacy tables", () => {
    const dir = makeTempDir();
    const stateDbPath = join(dir, "state.db");

    // Seed a legacy state.db directly with terminal rows (simulating pre-split versions).
    const legacy = new DatabaseSync(stateDbPath);
    legacy.exec(`
      CREATE TABLE terminals (
        id TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT NOT NULL, command TEXT,
        cols INTEGER NOT NULL, rows INTEGER NOT NULL, created_at INTEGER NOT NULL,
        active_at INTEGER NOT NULL, exit_code INTEGER, ended INTEGER NOT NULL DEFAULT 0,
        buffer TEXT NOT NULL DEFAULT '', session_id TEXT
      );
      CREATE TABLE terminal_frames (
        terminal_id TEXT NOT NULL, frame INTEGER NOT NULL, cols INTEGER NOT NULL,
        rows INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (terminal_id, frame)
      ) WITHOUT ROWID;
      CREATE TABLE terminal_snapshots (
        terminal_id TEXT PRIMARY KEY, frame INTEGER NOT NULL, cols INTEGER NOT NULL,
        rows INTEGER NOT NULL, data TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    legacy
      .prepare(
        "INSERT INTO terminals (id, cwd, title, cols, rows, created_at, active_at, ended, buffer, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("legacy-term", dir, "zsh", 80, 24, 100, 200, 0, "buf", "codex:s1");
    legacy
      .prepare("INSERT INTO terminal_frames (terminal_id, frame, cols, rows, data) VALUES (?, ?, ?, ?, ?)")
      .run("legacy-term", 1, 80, 24, "legacy-frame");
    legacy
      .prepare("INSERT INTO terminal_snapshots (terminal_id, frame, cols, rows, data) VALUES (?, ?, ?, ?, ?)")
      .run("legacy-term", 1, 80, 24, "legacy-snap");
    legacy.close();

    const store = new HostStore(stateDbPath);
    try {
      const terms = store.listTerminals();
      expect(terms).toHaveLength(1);
      expect(terms[0]).toMatchObject({ id: "legacy-term", title: "zsh", sessionId: "codex:s1" });
      expect(store.terminalSnapshot("legacy-term")?.data).toBe("legacy-snap");
      expect(store.terminalFrames("legacy-term", 0, 5).map((f) => f.data)).toEqual(["legacy-frame"]);
    } finally {
      store.close();
    }

    // Legacy state.db tables still exist (for old-version compatibility) and were cleared.
    const verify = new DatabaseSync(stateDbPath, { readOnly: true });
    try {
      expect((verify.prepare("SELECT COUNT(*) AS n FROM terminals").get() as { n: number }).n).toBe(0);
      expect((verify.prepare("SELECT COUNT(*) AS n FROM terminal_frames").get() as { n: number }).n).toBe(0);
      expect((verify.prepare("SELECT COUNT(*) AS n FROM terminal_snapshots").get() as { n: number }).n).toBe(0);
    } finally {
      verify.close();
    }
  });

  it("writes state-meta.backup.json and automatically restores user metadata after state.db corruption recovery", () => {
    const dir = makeTempDir();
    const stateDbPath = join(dir, "state.db");
    const backupPath = join(dir, "state-meta.backup.json");

    const store = new HostStore(stateDbPath);
    try {
      store.upsertSession({
        id: "codex:meta-1",
        agent: "codex",
        nativeId: "meta-1",
        cwd: dir,
        title: "Native title",
        model: "gpt-5.4",
        createdAt: 1000,
        updatedAt: 2000,
      });
      store.patchSession("codex:meta-1", { customTitle: "Pinned User Title", archived: true });
      store.saveWorktree({
        path: join(dir, "wt-1"),
        branch: "feat/resilience",
        source: dir,
        sourceCwd: dir,
        base: "abc123",
        createdAt: 1500,
      });
      store.enqueueClientMessage("codex:meta-1", "queued-1", [{ type: "text", text: "pending follow-up" }], 2100);
      store.upsertSession({
        id: "codex:to-delete",
        agent: "codex",
        nativeId: "to-delete",
        cwd: dir,
        createdAt: 1100,
        updatedAt: 1100,
      });
      store.removeSession("codex:to-delete");
      store.setDriverState("codex:meta-1", "overrides", JSON.stringify({ model: "gpt-5.4" }));
      store.setAgentState("codex", "models", JSON.stringify(["gpt-5.4"]));
    } finally {
      store.close();
    }

    expect(existsSync(backupPath)).toBe(true);
    const rawBackup = JSON.parse(readFileSync(backupPath, "utf8")) as { schema: number; sessions: unknown[] };
    expect(rawBackup.schema).toBe(1);
    expect(rawBackup.sessions.length).toBeGreaterThanOrEqual(1);

    // Destroy state.db to force corruption quarantine + rebuild.
    writeFileSync(stateDbPath, "corrupted-state-db-after-power-loss");
    const recovered = new HostStore(stateDbPath);
    try {
      expect(recovered.recoveredFromCorruption).toBe(true);
      expect(recovered.restoredMetadataFromBackup).toBe(true);

      const session = recovered.getSession("codex:meta-1");
      expect(session).toBeDefined();
      expect(session?.title).toBe("Pinned User Title");
      expect(session?.archived).toBe(true);
      expect(session?.model).toBe("gpt-5.4");
      expect(session?.state).toBe("offline");

      expect(recovered.listWorktrees()).toEqual([
        expect.objectContaining({ path: join(dir, "wt-1"), branch: "feat/resilience" }),
      ]);
      expect(recovered.listQueuedMessages("codex:meta-1")).toEqual([
        expect.objectContaining({
          clientMessageId: "queued-1",
          content: [{ type: "text", text: "pending follow-up" }],
        }),
      ]);
      expect(recovered.isRemoved("codex:to-delete")).toBe(true);
      expect(recovered.getDriverState("codex:meta-1", "overrides")).toBe(JSON.stringify({ model: "gpt-5.4" }));
      expect(recovered.getAgentState("codex", "models")).toBe(JSON.stringify(["gpt-5.4"]));
    } finally {
      recovered.close();
    }
  });

  it("re-imports an imported session's history after corruption recovery instead of trusting the lost log's cursors", async () => {
    const dir = makeTempDir();
    const stateDbPath = join(dir, "state.db");
    const texts = (events: { update: { sessionUpdate: string; content?: unknown } }[]) =>
      events.flatMap((e) => (e.update.sessionUpdate === "agent_message_chunk" ? [(e.update.content as { text: string }).text] : []));

    const store = new HostStore(stateDbPath);
    const driver = new HistoryDriver(dir);
    const hub = new SessionHub(store, [driver]);
    try {
      await hub.start();
      await hub.subscribe("fake:s1", 0, { event: () => {} });
      expect(driver.attaches).toBe(1);
      expect(store.getDriverState("fake:s1", "imported")).toBe("1");
      store.setDriverState("fake:s1", "compacted-seq", "2");
      store.setDriverState("fake:s1", "overrides", "{}");
    } finally {
      await hub.stop();
      store.close();
    }

    writeFileSync(stateDbPath, "corrupted-state-db-after-power-loss");
    const recovered = new HostStore(stateDbPath);
    const driver2 = new HistoryDriver(dir);
    const hub2 = new SessionHub(recovered, [driver2]);
    try {
      expect(recovered.restoredMetadataFromBackup).toBe(true);
      expect(recovered.getDriverState("fake:s1", "imported")).toBeUndefined();
      expect(recovered.getDriverState("fake:s1", "compacted-seq")).toBeUndefined();
      expect(recovered.getDriverState("fake:s1", "overrides")).toBe("{}");
      await hub2.start();
      await hub2.subscribe("fake:s1", 0, { event: () => {} });
      expect(driver2.attaches).toBe(1);
      expect(texts(recovered.readEvents("fake:s1", 0))).toEqual(["answer"]);
    } finally {
      await hub2.stop();
      recovered.close();
    }
  });

  it("offloads searchMessagesAsync to the read-only worker thread and matches synchronous search results", async () => {
    const dir = makeTempDir();
    const stateDbPath = join(dir, "state.db");
    const store = new HostStore(stateDbPath);
    try {
      store.upsertSession({
        id: "claude:search-1",
        agent: "claude",
        nativeId: "search-1",
        cwd: dir,
        createdAt: 1000,
        updatedAt: 2000,
      });
      store.appendEvent(
        "claude:search-1",
        { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "Investigate SQLite worker offload" } },
        2001,
      );
      store.appendEvent(
        "claude:search-1",
        { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Worker offload keeps event loop smooth" } },
        2002,
      );

      const syncRes = store.searchMessages("worker offload");
      const asyncRes = await store.searchMessagesAsync("worker offload");
      expect(asyncRes).toEqual(syncRes);
      expect(asyncRes.results).toHaveLength(1);
      expect(asyncRes.results[0]).toMatchObject({ sessionId: "claude:search-1", role: "agent" });

      const stats = await store.dbStatsAsync();
      expect(stats.exists).toBe(true);
      expect(stats.sessionCount).toBe(1);
      expect(stats.eventCount).toBe(2);
      expect(stats.quickCheck).toBe("ok");
      expect(stats.terminals?.exists).toBe(true);
    } finally {
      store.close();
    }

    // In-memory store falls back cleanly without spawning a worker.
    const memStore = new HostStore(":memory:");
    try {
      memStore.upsertSession({
        id: "claude:mem",
        agent: "claude",
        nativeId: "mem",
        cwd: dir,
        createdAt: 1000,
        updatedAt: 2000,
      });
      memStore.appendEvent(
        "claude:mem",
        { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "in-memory search check" } },
        2001,
      );
      const res = await memStore.searchMessagesAsync("memory search");
      expect(res.results).toHaveLength(1);
    } finally {
      memStore.close();
    }
  });

  it("exposes local-only desktop.dbStats RPC on a running Host and degrades safely on simulated SQLITE_FULL", async () => {
    const home = makeTempDir("linkshell-host-dbstats-");
    let host: RunningHost | undefined;
    try {
      host = await startHost({
        home,
        version: "0.0.0-test",
        drivers: () => [],
        iceServers: false,
        mdns: false,
        startupMaintenanceDelayMs: 60_000,
      });

      const client = await connectHost(host.paths.hostSocket);
      try {
        const stats = await client.call("desktop.dbStats", {});
        expect(stats.exists).toBe(true);
        expect(stats.quickCheck).toBe("ok");
        expect(stats.degraded).toBe(false);
        expect(stats.terminals?.exists).toBe(true);
      } finally {
        client.close();
      }
    } finally {
      await host?.stop();
    }

    // Verify runtime SQLITE_FULL degradation does not crash appendEvent.
    const dir = makeTempDir();
    const errors: StoreRuntimeError[] = [];
    const store = new HostStore(join(dir, "state.db"), { onRuntimeError: (e) => errors.push(e) });
    try {
      store.upsertSession({
        id: "codex:full-1",
        agent: "codex",
        nativeId: "full-1",
        cwd: dir,
        createdAt: 1000,
        updatedAt: 2000,
      });
      // Inject a simulated SQLITE_FULL error on insertEvent to test runtime degradation without filling disk.
      const internal = store as unknown as { stmts: { insertEvent: { run: () => never } } };
      internal.stmts.insertEvent = {
        run: () => {
          throw new Error("SQLITE_FULL: database or disk is full");
        },
      };
      const ev = store.appendEvent(
        "codex:full-1",
        { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "degraded chunk" } },
        2005,
      );
      expect(ev.sessionId).toBe("codex:full-1");
      expect(store.isDegraded).toBe(true);
      expect(store.degradedReason).toBe("full");
      expect(errors).toEqual([expect.objectContaining({ kind: "full", db: "state" })]);
    } finally {
      store.close();
    }
  });

  it("never reuses a seq handed out while the disk was full once writes succeed again", () => {
    const dir = makeTempDir();
    const store = new HostStore(join(dir, "state.db"));
    try {
      store.upsertSession({ id: "codex:seq-1", agent: "codex", nativeId: "seq-1", cwd: dir, createdAt: 1000, updatedAt: 1000 });
      const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk" as const, messageId: "m", content: { type: "text" as const, text } });
      const first = store.appendEvent("codex:seq-1", chunk("stored"));
      const internal = store as unknown as { stmts: { insertEvent: { run: (...args: unknown[]) => unknown } } };
      const realInsert = internal.stmts.insertEvent;
      internal.stmts.insertEvent = { run: () => { throw new Error("SQLITE_FULL: database or disk is full"); } };
      const lost = store.appendEvent("codex:seq-1", chunk("lost"));
      const lostBatch = store.appendEventsBatch("codex:seq-1", [{ update: chunk("lost-2") }]);
      internal.stmts.insertEvent = realInsert;
      const recovered = store.appendEvent("codex:seq-1", chunk("after"));
      const recoveredBatch = store.appendEventsBatch("codex:seq-1", [{ update: chunk("after-2") }]);
      const handedOut = [first.seq, lost.seq, ...lostBatch.map((e) => e.seq), recovered.seq, ...recoveredBatch.map((e) => e.seq)];
      expect(new Set(handedOut).size).toBe(handedOut.length);
      expect(handedOut).toEqual([...handedOut].sort((a, b) => a - b));
      expect(store.isDegraded).toBe(false);
    } finally {
      store.close();
    }
  });

  it("falls back to unstored events when SQLite already rolled the batch's transaction back on SQLITE_FULL", () => {
    const dir = makeTempDir();
    const store = new HostStore(join(dir, "state.db"));
    try {
      store.upsertSession({ id: "codex:gone-1", agent: "codex", nativeId: "gone-1", cwd: dir, createdAt: 1000, updatedAt: 1000 });
      const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk" as const, messageId: "m", content: { type: "text" as const, text } });
      const internal = store as unknown as { db: DatabaseSync; stmts: { insertEvent: { run: (...args: unknown[]) => unknown } } };
      // What SQLite does on some SQLITE_FULL / IOERR failures: the transaction is rolled back before the error surfaces.
      internal.stmts.insertEvent = {
        run: () => {
          internal.db.exec("ROLLBACK");
          throw new Error("SQLITE_FULL: database or disk is full");
        },
      };
      const events = store.appendEventsBatch("codex:gone-1", [{ update: chunk("a") }, { update: chunk("b") }]);
      expect(events.map((e) => e.seq)).toEqual([1, 2]);
      expect(store.degradedReason).toBe("full");
      expect(internal.db.isTransaction).toBe(false);
    } finally {
      store.close();
    }
  });

  it("continues from the stored last_seq for a session not in the cache while the disk is full", () => {
    const dir = makeTempDir();
    const store = new HostStore(join(dir, "state.db"));
    try {
      store.upsertSession({ id: "codex:cold-1", agent: "codex", nativeId: "cold-1", cwd: dir, createdAt: 1000, updatedAt: 1000 });
      const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk" as const, messageId: "m", content: { type: "text" as const, text } });
      const internal = store as unknown as {
        db: DatabaseSync;
        sessionsCache: Map<string, unknown>;
        stmts: { insertEvent: { run: (...args: unknown[]) => unknown } };
      };
      internal.db.prepare("UPDATE sessions SET last_seq = 500 WHERE id = ?").run("codex:cold-1");
      internal.sessionsCache.clear();
      internal.stmts.insertEvent = { run: () => { throw new Error("SQLITE_FULL: database or disk is full"); } };
      expect(store.appendEvent("codex:cold-1", chunk("lost")).seq).toBe(501);
      expect(store.appendEventsBatch("codex:cold-1", [{ update: chunk("x") }, { update: chunk("y") }]).map((e) => e.seq)).toEqual([502, 503]);
    } finally {
      store.close();
    }
  });

  it("moves terminals an older version wrote after a rollback, and copies every frame so replay has no gap", () => {
    const dir = makeTempDir();
    const stateDbPath = join(dir, "state.db");
    const store = new HostStore(stateDbPath);
    store.close();
    // A rolled-back older host kept writing terminals into state.db while terminals.db already had data.
    const legacy = new DatabaseSync(stateDbPath);
    const insertTerm = legacy.prepare(
      "INSERT INTO terminals (id, cwd, title, cols, rows, created_at, active_at, ended, buffer, session_id) VALUES (?, ?, ?, 80, 24, 1, 2, 0, '', NULL)",
    );
    const insertFrame = legacy.prepare("INSERT INTO terminal_frames (terminal_id, frame, cols, rows, data) VALUES (?, ?, 80, 24, ?)");
    for (const id of ["busy-a", "busy-b"]) {
      insertTerm.run(id, dir, id);
      for (let frame = 1; frame <= 6_000; frame++) insertFrame.run(id, frame, `${id}-${frame}`);
    }
    legacy.close();

    const reopened = new HostStore(stateDbPath);
    try {
      expect(reopened.listTerminals().map((t) => t.id).sort()).toEqual(["busy-a", "busy-b"]);
      expect(reopened.terminalFrames("busy-a", 5_990, 6_000).map((f) => f.data)).toEqual(
        Array.from({ length: 10 }, (_, i) => `busy-a-${5_991 + i}`),
      );
    } finally {
      reopened.close();
    }
    const terminalsDb = new DatabaseSync(join(dir, "terminals.db"), { readOnly: true });
    const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
    try {
      for (const id of ["busy-a", "busy-b"]) {
        const row = terminalsDb
          .prepare("SELECT COUNT(*) AS n, MIN(frame) AS lo, MAX(frame) AS hi FROM terminal_frames WHERE terminal_id = ?")
          .get(id) as { n: number; lo: number; hi: number };
        expect(row).toEqual({ n: 6_000, lo: 1, hi: 6_000 });
      }
      expect((stateDb.prepare("SELECT COUNT(*) AS n FROM terminal_frames").get() as { n: number }).n).toBe(0);
    } finally {
      terminalsDb.close();
      stateDb.close();
    }
  });
});
