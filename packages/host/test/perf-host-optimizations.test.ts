import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentBlock, SessionEvent, SessionNotice, SessionSummary, SessionUpdate } from "@linkshell/wire";
import type { AgentDriver, DiscoveredSession, DriverHost, HistoryItem } from "../src/drivers/types.js";
import type { DriverBehavior } from "../src/drivers/behavior.js";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";
import { SessionHub } from "../src/hub.js";
import {
  MESSAGE_TEXT_CAP,
  PREVIEW_LENGTH,
  compact,
  computeSummaryPatch,
  type LiveSession,
} from "../src/hub-helpers.js";
import { HostStore } from "../src/store.js";

const dirs: string[] = [];
function makeTempDir(prefix = "lsh-perf-host-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const textBlock = (t: string): ContentBlock => ({ type: "text", text: t });
const msgChunk = (messageId: string, t: string, replace?: boolean): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  messageId,
  ...(replace ? { replace: true } : {}),
  content: textBlock(t),
});

class GateDriver implements AgentDriver {
  readonly id = "fake";
  readonly label = "Fake";
  readonly tier = "multi_client" as const;
  readonly capabilities = {
    interrupt: true,
    steer: false,
    permissions: true,
    images: false,
    fork: false,
    models: false,
    modes: false,
  };
  readonly behavior: DriverBehavior = {
    desktop: "multi_client",
    history: "native-snapshot",
    turnCompletion: "native-events",
    busyInput: "queue",
    fork: "context",
    detach: "local-only",
  };
  host!: DriverHost;
  sessions: DiscoveredSession[] = [];
  attachImpl: (nativeId: string) => Promise<HistoryItem[]> = async () => [];
  attachCalls = 0;
  detachWhenIdle = true;
  detachCalls = 0;

  async start(host: DriverHost) {
    this.host = host;
    return { installed: true, version: "1.0" };
  }
  async stop() {}
  status() {
    return { installed: true, version: "1.0" };
  }
  async listSessions() {
    return this.sessions;
  }
  async createSession(options: { cwd: string }) {
    return { nativeId: "created", cwd: options.cwd, createdAt: 10, updatedAt: 10 };
  }
  async attach(nativeId: string) {
    this.attachCalls += 1;
    return this.attachImpl(nativeId);
  }
  async detach() {
    this.detachCalls += 1;
  }
  async prompt() {
    return "started" as const;
  }
  async cancel() {}
  async respondPermission() {}
}

describe("Host performance optimizations", () => {
  describe("A. SessionHub.subscribe instant SQLite replay decoupled from cold ensureAttached", () => {
    it("replays stored SQLite history immediately (<50ms) while cold driver.attach spins up, then streams tail deltas live", async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, "state.db");

      // Phase 1: populate an imported stored session in state.db (as before a Host restart or idle detach).
      const seedStore = new HostStore(dbPath);
      seedStore.upsertSession({
        id: "fake:cold-1",
        agent: "fake",
        nativeId: "cold-1",
        cwd: dir,
        title: "Existing conversation",
        createdAt: 1_000,
        updatedAt: 2_000,
      });
      seedStore.appendEventsBatch("fake:cold-1", [
        { update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: textBlock("hello") }, ts: 1_100, itemId: "u1" },
        { update: { sessionUpdate: "ls_turn", state: "started" }, ts: 1_101 },
        { update: msgChunk("a1", "stored answer from SQLite"), ts: 1_200, itemId: "a1" },
        { update: { sessionUpdate: "ls_message_done", messageId: "a1", role: "agent" }, ts: 1_201 },
        { update: { sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }, ts: 1_202 },
      ]);
      seedStore.setDriverState("fake:cold-1", "imported", "1");
      seedStore.close();

      // Phase 2: fresh Host/SessionHub boot where driver.attach() blocks on a cold agent startup gate.
      const store = new HostStore(dbPath);
      const driver = new GateDriver();
      driver.sessions = [{ nativeId: "cold-1", cwd: dir, createdAt: 1_000, updatedAt: 2_500, state: "idle" }];
      const attachGate = deferred<HistoryItem[]>();
      driver.attachImpl = () => attachGate.promise;

      const hub = new SessionHub(store, [driver], () => {}, dir);
      await hub.start({ discoveryIntervalMs: 0 });
      try {
        const received: SessionEvent[] = [];
        const t0 = performance.now();
        const subResult = await hub.subscribe("fake:cold-1", 0, {
          event: (ev) => received.push(ev),
        });
        const elapsedMs = performance.now() - t0;

        // Subscribe returned immediately with stored SQLite events WITHOUT waiting for attachGate!
        expect(elapsedMs).toBeLessThan(50);
        expect(driver.attachCalls).toBe(1);
        expect(subResult.startSeq).toBe(0);
        expect(subResult.session.lastSeq).toBe(5);
        expect(received.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);

        // Emit a live update while attach is still in flight (buffered until history import completes).
        driver.host.update("fake", "cold-1", msgChunk("a2-live", " + live after attach"), "a2-live", 2_600);
        expect(received).toHaveLength(5);

        // Cold agent finishes spinning up and reports both an already-logged item (a1) and a new external tail item (a2).
        attachGate.resolve([
          { itemId: "u1", ts: 1_100, updates: [{ sessionUpdate: "user_message_chunk", messageId: "u1", content: textBlock("hello") }] },
          { itemId: "a1", ts: 1_200, updates: [msgChunk("a1", "stored answer from SQLite")] },
          { itemId: "a2-ext", ts: 2_400, updates: [msgChunk("a2-ext", "external transcript delta")] },
        ]);
        await attachGate.promise;
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Duplicate u1/a1 skipped; external tail delta (seq 6) and buffered live update (seq 7) streamed in order!
        expect(received.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
        expect(received[5]?.update).toEqual(msgChunk("a2-ext", "external transcript delta"));
        expect(received[6]?.update).toEqual(msgChunk("a2-live", " + live after attach"));
      } finally {
        attachGate.resolve([]);
        await hub.stop();
        store.close();
      }
    });

    it("surfaces background attach errors via subscriber.notice only while still subscribed, and awaits first-time discovery synchronously", async () => {
      const dir = makeTempDir();
      const store = new HostStore(join(dir, "state.db"));
      const driver = new GateDriver();
      driver.sessions = [
        { nativeId: "stored", cwd: dir, createdAt: 100, updatedAt: 200, state: "idle" },
        { nativeId: "first-time", cwd: dir, createdAt: 100, updatedAt: 300, state: "idle" },
      ];
      const hub = new SessionHub(store, [driver], () => {}, dir);
      await hub.start({ discoveryIntervalMs: 0 });
      try {
        // Seed "fake:stored" with a persisted turn so it takes the instant SQLite replay path.
        store.appendEventsBatch("fake:stored", [
          { update: { sessionUpdate: "user_message_chunk", messageId: "u0", content: textBlock("cached") }, ts: 150, itemId: "u0" },
        ]);

        const failGate = deferred<HistoryItem[]>();
        // Suppress unhandled rejection tracking before attaching inside subscribe.
        failGate.promise.catch(() => {});
        driver.attachImpl = (nativeId) => {
          if (nativeId === "stored") return failGate.promise;
          return Promise.resolve([{ itemId: "ft-1", ts: 300, updates: [msgChunk("ft-1", "imported on first open")] }]);
        };

        const notices: SessionNotice[] = [];
        const events: SessionEvent[] = [];
        const sub = {
          event: (e: SessionEvent) => events.push(e),
          notice: (n: SessionNotice) => notices.push(n),
        };
        await hub.subscribe("fake:stored", 0, sub);
        expect(events).toHaveLength(1);
        expect(notices).toEqual([]);

        failGate.reject(new Error("cold process crashed"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(notices).toEqual([
          expect.objectContaining({
            severity: "warning",
            description: expect.stringContaining("cold process crashed"),
          }),
        ]);

        // Unsubscribing before a slow background attach fails must not notify the detached subscriber.
        hub.unsubscribe("fake:stored", sub);
        const failGate2 = deferred<HistoryItem[]>();
        failGate2.promise.catch(() => {});
        driver.attachImpl = () => failGate2.promise;
        const notices2: SessionNotice[] = [];
        const sub2 = { event: () => {}, notice: (n: SessionNotice) => notices2.push(n) };
        await hub.subscribe("fake:stored", 0, sub2);
        hub.unsubscribe("fake:stored", sub2);
        failGate2.reject(new Error("late failure after leave"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(notices2).toEqual([]);

        // First-time discovery ("fake:first-time", lastSeq === 0) awaits ensureAttached synchronously.
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        driver.attachImpl = async () => {
          await firstGate;
          return [{ itemId: "ft-1", ts: 300, updates: [msgChunk("ft-1", "imported on first open")] }];
        };
        const firstEvents: SessionEvent[] = [];
        let firstResolved = false;
        const firstSubPromise = hub
          .subscribe("fake:first-time", 0, { event: (e) => firstEvents.push(e) })
          .then((res) => {
            firstResolved = true;
            return res;
          });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(firstResolved).toBe(false);
        releaseFirst();
        await firstSubPromise;
        expect(firstResolved).toBe(true);
        expect(firstEvents.map((e) => e.update)).toEqual([msgChunk("ft-1", "imported on first open")]);
      } finally {
        await hub.stop();
        store.close();
      }
    });
  });

  describe("B. SQLite WAL pragmas, appendEventsBatch, range compactTurnChunks & live.messageText cap", () => {
    it("configures high-speed WAL pragmas and batches event bursts in a single transaction via appendEventsBatch", () => {
      const dir = makeTempDir();
      const dbPath = join(dir, "state.db");
      const store = new HostStore(dbPath);
      try {
        const rawDb = (store as unknown as { db: DatabaseSync }).db;
        const cacheSize = (rawDb.prepare("PRAGMA cache_size").get() as { cache_size: number }).cache_size;
        const tempStore = (rawDb.prepare("PRAGMA temp_store").get() as { temp_store: number }).temp_store;
        const journalMode = String((rawDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase();
        const mmapSize = Number((rawDb.prepare("PRAGMA mmap_size").get() as { mmap_size?: number } | undefined)?.mmap_size ?? 0);

        expect(cacheSize).toBe(-32000);
        expect(tempStore).toBe(2); // 2 = MEMORY
        expect(journalMode).toBe("wal");
        expect(mmapSize).toBeGreaterThanOrEqual(0);

        store.upsertSession({
          id: "codex:batch-1",
          agent: "codex",
          nativeId: "batch-1",
          cwd: dir,
          createdAt: 1_000,
          updatedAt: 1_000,
        });

        const appended = store.appendEventsBatch("codex:batch-1", [
          { update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: textBlock("batch test") }, ts: 1_500, itemId: "u1" },
          { update: { sessionUpdate: "ls_turn", state: "started" }, ts: 1_501 },
          { update: msgChunk("m1", "hello "), ts: 1_502 },
          { update: msgChunk("m1", "world"), ts: 1_503, itemId: "m1" },
          { update: { sessionUpdate: "ls_config", options: [] }, ts: 9_999, activity: false },
        ]);

        expect(appended.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
        expect(store.isItemLogged("codex:batch-1", "u1")).toBe(true);
        expect(store.isItemLogged("codex:batch-1", "m1")).toBe(true);
        expect(store.hasTurnEvents("codex:batch-1")).toBe(true);
        // Non-activity update at ts=9_999 must not bump updatedAt past 1_503.
        expect(store.getSession("codex:batch-1")).toMatchObject({ lastSeq: 5, updatedAt: 1_503 });
      } finally {
        store.close();
      }
    });

    it("deletes compacted chunk runs using contiguous BETWEEN ranges instead of per-row syscalls, including multi-pass spans", () => {
      const dir = makeTempDir();
      const store = new HostStore(join(dir, "state.db"));
      try {
        const sid = "codex:range-compact";
        store.upsertSession({
          id: sid,
          agent: "codex",
          nativeId: "range-compact",
          cwd: dir,
          createdAt: 1_000,
          updatedAt: 1_000,
        });

        const entries: { update: SessionUpdate; ts: number }[] = [
          { update: { sessionUpdate: "ls_turn", state: "started" }, ts: 1_001 },
        ];
        for (let i = 0; i < 600; i++) {
          entries.push({ update: msgChunk("m-big", `tok${i}-`), ts: 1_002 + i });
        }
        entries.push({ update: { sessionUpdate: "ls_message_done", messageId: "m-big", role: "agent" }, ts: 2_000 });
        entries.push({ update: { sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }, ts: 2_001 });
        store.appendEventsBatch(sid, entries);

        const stmts = (store as unknown as { stmts: { compactDeleteEventsRange: { run: (...args: unknown[]) => unknown } } }).stmts;
        const rangeSpy = vi.spyOn(stmts.compactDeleteEventsRange, "run");

        // Pass 1 stops right before the trailing run (advancing cursor past seq 1 `ls_turn`),
        // Pass 2 merges a 250-row prefix [2..251] in 1 range DELETE [2, 250],
        // and Pass 3 merges the kept prefix (251) + remaining suffix (252..601) in 1 range DELETE [251, 600]!
        const firstPass = store.compactTurnChunks(sid, { maxScanRows: 250, maxBatches: 2 });
        expect(firstPass.removedRows).toBe(249);
        expect(rangeSpy).toHaveBeenCalledTimes(1);
        expect(rangeSpy).toHaveBeenCalledWith(sid, 2, 250);

        rangeSpy.mockClear();
        const remaining = store.compactTurnChunks(sid, { maxScanRows: 1_000, maxBatches: 4 });
        expect(remaining.removedRows).toBe(350);
        expect(rangeSpy).toHaveBeenCalledTimes(1);
        expect(rangeSpy).toHaveBeenCalledWith(sid, 251, 600);

        const finalEvents = store.readEvents(sid, 0, 100);
        expect(finalEvents.map((e) => e.seq)).toEqual([1, 601, 602, 603]);
        const expectedText = Array.from({ length: 600 }, (_, i) => `tok${i}-`).join("");
        expect(finalEvents[1]?.update).toEqual(msgChunk("m-big", expectedText, true));
      } finally {
        store.close();
      }
    });

    it("caps live.messageText at 512 chars during 60KB streaming while preserving exact 160-char preview and replace: true", () => {
      const summary: SessionSummary = {
        id: "codex:preview-cap",
        agent: "codex",
        nativeId: "preview-cap",
        cwd: "/repo",
        state: "running",
        pendingPermissions: 0,
        createdAt: 1,
        updatedAt: 1,
        lastSeq: 0,
        archived: false,
      };
      const live: LiveSession = {
        attached: true,
        subscribers: new Set(),
        messageText: new Map(),
        permissions: new Map(),
        turnActive: true,
        held: [],
      };
      const hooks = { onPermissionTouch: () => {}, onGoalUpdate: () => {} };

      // Leading whitespace chunks must not starve the 512-char preview buffer.
      computeSummaryPatch(summary, live, msgChunk("m1", "   \n\n   "), hooks);
      expect(live.messageText.get("m1")).toBe("");

      // Stream 2,200 chunks (>64 KB total).
      let fullText = "";
      for (let i = 0; i < 2_200; i++) {
        const piece = `segment-${i}-abcdef0123456789 `;
        fullText += piece;
        computeSummaryPatch(summary, live, msgChunk("m1", piece), hooks);
        expect(live.messageText.get("m1")!.length).toBeLessThanOrEqual(MESSAGE_TEXT_CAP);
      }
      expect(fullText.length).toBeGreaterThan(60_000);
      expect(live.messageText.get("m1")!.length).toBe(MESSAGE_TEXT_CAP);

      const { patch: donePatch } = computeSummaryPatch(
        summary,
        live,
        { sessionUpdate: "ls_message_done", messageId: "m1", role: "agent" },
        hooks,
      );
      expect(donePatch.preview).toBe(compact(fullText, PREVIEW_LENGTH));
      expect(live.messageText.has("m1")).toBe(false);

      // A `replace: true` chunk after reaching MESSAGE_TEXT_CAP still replaces the draft cleanly.
      for (let i = 0; i < 100; i++) {
        computeSummaryPatch(summary, live, msgChunk("m2", "draft-padding-text-"), hooks);
      }
      expect(live.messageText.get("m2")!.length).toBe(MESSAGE_TEXT_CAP);
      computeSummaryPatch(summary, live, msgChunk("m2", "concise replaced answer", true), hooks);
      expect(live.messageText.get("m2")).toBe("concise replaced answer");
      const { patch: replacedPatch } = computeSummaryPatch(
        summary,
        live,
        { sessionUpdate: "ls_message_done", messageId: "m2", role: "agent" },
        hooks,
      );
      expect(replacedPatch.preview).toBe("concise replaced answer");
    });
  });

  describe("C. Deferred post-start HostStore.runMaintenance()", () => {
    it("accepts RPCs on host.sock before startup runMaintenance fires, runs after delay, and cancels safely on early stop()", async () => {
      const maintSpy = vi.spyOn(HostStore.prototype, "runMaintenance");

      // 1. Socket is live immediately while startup maintenance is still deferred; early stop() cancels it without touching closed DB.
      const homeEarly = makeTempDir("lsh-maint-early-");
      const earlyHost = await startHost({
        home: homeEarly,
        version: "test-perf",
        drivers: () => [new GateDriver()],
        iceServers: false,
        startupMaintenanceDelayMs: 500,
        log: () => {},
      });
      const earlyClient = await connectHost(earlyHost.paths.hostSocket);
      try {
        expect(maintSpy).not.toHaveBeenCalled();
        const info = await earlyClient.call("machine.info", {});
        expect(info.hostVersion).toBe("test-perf");
        expect(maintSpy).not.toHaveBeenCalled();
      } finally {
        earlyClient.close();
        await earlyHost.stop();
      }
      // Wait past the 500ms timer window to verify early stop() cancelled the timer cleanly.
      await new Promise((resolve) => setTimeout(resolve, 560));
      expect(maintSpy).not.toHaveBeenCalled();

      // 2. Normal running host executes deferred startup maintenance asynchronously after startupMaintenanceDelayMs.
      const homeDelayed = makeTempDir("lsh-maint-delayed-");
      const delayedHost = await startHost({
        home: homeDelayed,
        version: "test-perf-2",
        drivers: () => [new GateDriver()],
        iceServers: false,
        startupMaintenanceDelayMs: 40,
        log: () => {},
      });
      try {
        expect(maintSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(maintSpy).toHaveBeenCalledTimes(1), { timeout: 2_000 });
      } finally {
        await delayedHost.stop();
      }
    });
  });
});
