import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcError, toBase64, type SessionEvent, type SessionUpdate } from "@linkshell/wire";
import { downloadFile } from "../src/file-download.js";
import { HostLink, type SocketLike } from "../src/host-link.js";
import {
  addOptimisticMessage,
  applyEvent,
  applyEvents,
  emptyView,
  findTool,
  markMessageFailed,
  prependEvents,
  removeItem,
  trimViewForSnapshot,
  unchangedTimelinePrefix,
  type SessionView,
  type TimelineItem,
} from "../src/timeline.js";

const text = (t: string) => ({ type: "text" as const, text: t });

describe("perf-client optimizations", () => {
  describe("A. timeline.ts O(1) cross-batch WeakMap metadata & nested subagent lookup", () => {
    it("streams 100 batches into a 10,000-item session with nested subagents in O(1) with ZERO historical item scans", () => {
      let seq = 0;
      const ev = (update: SessionUpdate, ts = 1_000 + seq): SessionEvent => ({
        sessionId: "s-10k",
        seq: ++seq,
        ts,
        update,
      });

      // Build 10,000 items across historical turns, including 40 nested subagent trees.
      const setupEvents: SessionEvent[] = [ev({ sessionUpdate: "ls_turn", state: "started" })];
      for (let i = 0; i < 40; i += 1) {
        const rootSubId = `hist-sub-${i}`;
        const nestedSubId = `hist-nested-${i}`;
        const leafToolId = `hist-leaf-${i}`;
        setupEvents.push(
          ev({
            sessionUpdate: "tool_call",
            toolCallId: rootSubId,
            title: `Subagent ${i}`,
            kind: "other",
            status: "in_progress",
            detail: { type: "subagent", action: "spawn" },
          }),
          ev({
            sessionUpdate: "tool_call",
            parentToolCallId: rootSubId,
            toolCallId: nestedSubId,
            title: `Worker ${i}`,
            kind: "other",
            status: "in_progress",
            detail: { type: "subagent", action: "spawn" },
          }),
          ev({
            sessionUpdate: "tool_call",
            parentToolCallId: nestedSubId,
            toolCallId: leafToolId,
            title: `Read ${i}`,
            kind: "read",
            status: "completed",
          }),
          ev({
            sessionUpdate: "tool_call_update",
            parentToolCallId: rootSubId,
            toolCallId: nestedSubId,
            status: "completed",
          }),
          ev({
            sessionUpdate: "tool_call_update",
            toolCallId: rootSubId,
            status: "completed",
          }),
        );
      }

      const remaining = 10_000 - 40;
      for (let i = 0; i < remaining; i += 1) {
        if (i % 2 === 0) {
          setupEvents.push(
            ev({
              sessionUpdate: "user_message_chunk",
              messageId: `u-${i}`,
              content: text(`Prompt ${i}`),
            }),
          );
        } else {
          setupEvents.push(
            ev({
              sessionUpdate: "ls_message",
              role: "agent",
              messageId: `a-${i}`,
              content: [text(`Reply ${i}`)],
            }),
          );
        }
      }
      setupEvents.push(ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }));

      let view = applyEvents(emptyView("s-10k"), setupEvents);
      expect(view.items).toHaveLength(10_000);

      // Install getter traps on the first 9,950 historical items: an O(N) scan (like the old
      // `rebuildBatchSets`, `settleStreaming`, `settleCalls`, or linear `findTool`) would read `.kind`
      // thousands of times per batch, whereas O(1) WeakMap seeding reads them ZERO times!
      let historicalReads = 0;
      for (let i = 0; i < 9_950; i += 1) {
        const original = view.items[i]!;
        const kindValue = original.kind;
        Object.defineProperty(original, "kind", {
          get() {
            historicalReads += 1;
            return kindValue;
          },
          enumerable: true,
          configurable: true,
        });
      }

      const baseItemsBeforeTurn = view.items;
      // Start a new turn with active 3-level nested subagents + 100 streaming 16ms batches.
      view = applyEvents(view, [
        ev({ sessionUpdate: "user_message_chunk", messageId: "u-live", content: text("Go fast") }),
        ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t-live" }),
        ev({
          sessionUpdate: "tool_call",
          toolCallId: "live-workflow",
          title: "Swarm",
          kind: "other",
          status: "in_progress",
          detail: { type: "subagent", action: "spawn" },
        }),
        ev({
          sessionUpdate: "tool_call",
          parentToolCallId: "live-workflow",
          toolCallId: "live-worker",
          title: "Worker",
          kind: "other",
          status: "in_progress",
          detail: { type: "subagent", action: "spawn" },
        }),
        ev({
          sessionUpdate: "tool_call",
          parentToolCallId: "live-worker",
          toolCallId: "live-grep",
          title: "Grep",
          kind: "search",
          status: "in_progress",
        }),
      ]);

      const startMs = performance.now();
      let prevLoopItems = view.items;
      for (let tick = 0; tick < 100; tick += 1) {
        view = applyEvents(view, [
          ev({
            sessionUpdate: "agent_message_chunk",
            parentToolCallId: "live-worker",
            messageId: "worker-msg",
            content: text("w"),
          }),
          ev({
            sessionUpdate: "agent_message_chunk",
            messageId: "main-stream",
            content: text(`chunk-${tick} `),
          }),
        ]);
        expect(unchangedTimelinePrefix(prevLoopItems, view.items, 10_000)).toBe(true);
        prevLoopItems = view.items;
      }

      // Settle tools and end turn.
      view = applyEvents(view, [
        ev({
          sessionUpdate: "tool_call_update",
          parentToolCallId: "live-worker",
          toolCallId: "live-grep",
          status: "completed",
        }),
        ev({ sessionUpdate: "ls_message_done", messageId: "main-stream", role: "agent" }),
        ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "t-live", stopReason: "end_turn" }),
      ]);
      const elapsedMs = performance.now() - startMs;

      // Zero historical item `.kind` reads across 100+ batches, nested subagent routing, and turn settlement!
      expect(historicalReads).toBe(0);
      expect(elapsedMs).toBeLessThan(250);
      expect(unchangedTimelinePrefix(baseItemsBeforeTurn, view.items, 10_000)).toBe(true);

      // O(depth) nested tool lookup hits directly without scanning sibling historical subagents:
      // `live-grep` reads 0 historical items, `hist-leaf-17` touches ONLY `hist-sub-17` (1 read),
      // and `non-existent-tool` short-circuits in O(1) with 0 reads!
      expect(findTool(view, "live-grep")).toMatchObject({ id: "live-grep", status: "completed" });
      expect(historicalReads).toBe(0);
      expect(findTool(view, "hist-leaf-17")).toMatchObject({ id: "hist-leaf-17", status: "completed" });
      expect(historicalReads).toBe(1);
      expect(findTool(view, "non-existent-tool")).toBeUndefined();
      expect(historicalReads).toBe(1);
    });

    it("preserves 100% immutability across branched SessionView snapshots, placeholder adoption, and cold JSON hydration", () => {
      let seq = 0;
      const ev = (update: SessionUpdate, ts = 2_000 + seq): SessionEvent => ({
        sessionId: "s-imm",
        seq: ++seq,
        ts,
        update,
      });

      // Out-of-order grandchild arrives before its parent worker is announced under workflow.
      const snap1 = applyEvents(emptyView("s-imm"), [
        ev({ sessionUpdate: "ls_turn", state: "started" }),
        ev({
          sessionUpdate: "tool_call",
          toolCallId: "wf",
          title: "Workflow",
          kind: "other",
          status: "in_progress",
          detail: { type: "subagent", action: "spawn" },
        }),
        ev({
          sessionUpdate: "tool_call",
          parentToolCallId: "orphan-worker",
          toolCallId: "deep-tool",
          title: "Deep read",
          kind: "read",
          status: "in_progress",
        }),
        ev({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: text("Hello"),
        }),
      ]);
      const snap1Json = JSON.stringify(snap1);

      // Branch A: adopt placeholder under `wf` and complete `deep-tool`.
      const branchA = applyEvents(snap1, [
        ev({
          sessionUpdate: "tool_call",
          parentToolCallId: "wf",
          toolCallId: "orphan-worker",
          title: "Adopted Worker",
          kind: "other",
          status: "in_progress",
          detail: { type: "subagent", action: "spawn" },
        }),
        ev({
          sessionUpdate: "tool_call_update",
          parentToolCallId: "orphan-worker",
          toolCallId: "deep-tool",
          status: "completed",
          appendOutput: "done",
        }),
      ]);

      // Branch B from the exact same `snap1`: end turn directly and remove an item.
      const branchB = removeItem(
        applyEvent(snap1, ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" })),
        "m1",
      );

      // `snap1` was never mutated in place by either branch!
      expect(JSON.stringify(snap1)).toBe(snap1Json);
      expect(findTool(snap1, "deep-tool")).toMatchObject({ status: "in_progress", output: "" });

      // Branch A routed `deep-tool` under `wf -> orphan-worker` and removed top-level placeholder.
      expect(branchA.items.map((it) => it.id)).toEqual(["wf", "m1"]);
      expect(findTool(branchA, "deep-tool")).toMatchObject({ status: "completed", output: "done" });

      // Branch B settled `m1` before removing it and left `orphan-worker` at top level.
      expect(branchB.items.map((it) => it.id)).toEqual(["wf", "orphan-worker"]);

      // Cold-hydrated view (brand-new object graph not in WeakMap) lazily rebuilds metadata and routes cleanly.
      const coldHydrated = JSON.parse(JSON.stringify(branchA)) as SessionView;
      expect(findTool(coldHydrated, "deep-tool")).toMatchObject({ status: "completed", output: "done" });
      const afterCold = applyEvent(
        coldHydrated,
        ev({
          sessionUpdate: "tool_call",
          parentToolCallId: "orphan-worker",
          toolCallId: "post-hydrate-tool",
          title: "Write",
          kind: "edit",
          status: "completed",
        }),
      );
      expect(findTool(afterCold, "post-hydrate-tool")).toMatchObject({ id: "post-hydrate-tool", status: "completed" });
    });

    it("detects mid-array mutations accurately in unchangedTimelinePrefix", () => {
      let seq = 0;
      const ev = (update: SessionUpdate): SessionEvent => ({
        sessionId: "s-delta",
        seq: ++seq,
        ts: 1000 + seq,
        update,
      });

      const v1 = applyEvents(emptyView("s-delta"), [
        ev({ sessionUpdate: "ls_turn", state: "started" }),
        ev({ sessionUpdate: "plan", planId: "shared", entries: [{ content: "step 1", priority: "medium", status: "pending" }] }),
        ev({ sessionUpdate: "ls_message", role: "agent", messageId: "a1", content: [text("Turn 1")] }),
        ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
        ev({ sessionUpdate: "user_message_chunk", messageId: "u2", content: text("Turn 2") }),
        ev({ sessionUpdate: "ls_turn", state: "started" }),
        ev({ sessionUpdate: "agent_message_chunk", messageId: "a2", content: text("Working") }),
      ]);

      // Tail-only chunk preserves prefix 0..3.
      const v2 = applyEvent(v1, ev({ sessionUpdate: "agent_message_chunk", messageId: "a2", content: text("...") }));
      expect(unchangedTimelinePrefix(v1.items, v2.items, 3)).toBe(true);

      // Updating named `plan:shared` moves it out of index 0 into the active turn -> prefix 0..3 WAS touched!
      const v3 = applyEvent(
        v2,
        ev({ sessionUpdate: "plan", planId: "shared", entries: [{ content: "step 1", priority: "medium", status: "completed" }] }),
      );
      expect(unchangedTimelinePrefix(v2.items, v3.items, 3)).toBe(false);
    });
  });

  describe("C. trimViewForSnapshot startSeq preservation & history pagination continuity", () => {
    it("advances startSeq accurately when slicing >80 items so prependEvents reconstructs dropped history without gaps or duplicate text", () => {
      let seq = 0;
      const allEvents: SessionEvent[] = [];
      const push = (update: SessionUpdate) => {
        allEvents.push({ sessionId: "s-trim", seq: ++seq, ts: 10_000 + seq, update });
      };

      for (let turn = 0; turn < 60; turn += 1) {
        push({ sessionUpdate: "user_message_chunk", messageId: `u-${turn}`, content: text(`User ${turn}`) });
        push({ sessionUpdate: "ls_turn", state: "started" });
        push({ sessionUpdate: "agent_message_chunk", messageId: `a-${turn}`, content: text(`PartA-${turn} `) });
        push({ sessionUpdate: "agent_message_chunk", messageId: `a-${turn}`, content: text(`PartB-${turn}`) });
        push({ sessionUpdate: "ls_message_done", messageId: `a-${turn}`, role: "agent" });
        push({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" });
      }

      const fullView = applyEvents(emptyView("s-trim"), allEvents);
      expect(fullView.items).toHaveLength(120);
      expect(fullView.startSeq).toBe(0);

      // Trim to last 80 items (dropping first 40 items = first 20 turns).
      const trimmed = trimViewForSnapshot(fullView, 80);
      expect(trimmed.items).toHaveLength(80);
      expect(trimmed.startSeq).toBeGreaterThan(0);
      expect(trimmed.startSeq).toBeLessThan(trimmed.lastSeq);
      expect(trimmed.index[trimmed.items[0]!.id]).toBe(0);
      expect(trimmed.index[trimmed.items[79]!.id]).toBe(79);

      // Simulate cold restart (`JSON.parse(JSON.stringify(trimmed))`) followed by `loadEarlier`
      // (`sessions.history({ beforeSeq: trimmed.startSeq + 1 })` -> events with `seq <= trimmed.startSeq`).
      const hydrated = JSON.parse(JSON.stringify(trimmed)) as SessionView;
      const earlierPageEvents = allEvents.filter((e) => e.seq <= hydrated.startSeq);
      const restored = prependEvents(hydrated, earlierPageEvents, 0);

      expect(restored.startSeq).toBe(0);
      expect(restored.items).toHaveLength(120);
      expect(restored.items.map((it) => it.id)).toEqual(fullView.items.map((it) => it.id));
      // Boundary item must NOT have duplicated `"PartA-20 PartB-20PartA-20 PartB-20"` text!
      const boundaryAgent = restored.items.find((it) => it.id === "a-20");
      expect(boundaryAgent).toMatchObject({ kind: "agent", text: "PartA-20 PartB-20" });
    });

    it("never leaves startSeq === 0 on synthetic views when earlier items are dropped, and leaves short views untouched", () => {
      const syntheticItems: TimelineItem[] = Array.from({ length: 100 }, (_, i) => ({
        kind: "agent" as const,
        id: `msg-${i}`,
        text: `Message ${i}`,
        streaming: false,
        ts: 1000 + i,
      }));
      const index: Record<string, number> = {};
      syntheticItems.forEach((it, i) => {
        index[it.id] = i;
      });
      const syntheticView: SessionView = {
        ...emptyView("s-syn"),
        startSeq: 0,
        lastSeq: 250,
        items: syntheticItems,
        index,
      };

      const unchanged = trimViewForSnapshot(syntheticView, 100);
      expect(unchanged).toBe(syntheticView);
      expect(unchanged.startSeq).toBe(0);

      const trimmed60 = trimViewForSnapshot(syntheticView, 60);
      expect(trimmed60.items).toHaveLength(60);
      expect(trimmed60.items[0]?.id).toBe("msg-40");
      expect(trimmed60.startSeq).toBeGreaterThan(0);
      expect(trimmed60.startSeq).toBeLessThanOrEqual(250);
    });
  });

  describe("D. downloadFile concurrent sliding window, out-of-order reassembly & cancellation", () => {
    it("pipelines up to 6 concurrent 512 KiB chunk requests and writes strictly in byte-offset order even when responses arrive out of order", async () => {
      const chunkSize = 524_288; // 512 KiB
      const totalChunks = 9; // 1 probe + 8 pipelined chunks = 4.5 MiB
      const totalSize = chunkSize * totalChunks;
      const source = new Uint8Array(totalSize);
      for (let i = 0; i < totalSize; i += 1) {
        source[i] = (i * 31 + (i >>> 11)) & 0xff;
      }

      let currentInFlight = 0;
      let maxObservedInFlight = 0;
      const pendingByOffset = new Map<
        number,
        { resolve: (part: unknown) => void; reject: (err: unknown) => void; maxBytes: number }
      >();

      const call = vi.fn(
        (
          _method: string,
          params: { path: string; offset: number; maxBytes: number; revision?: string },
        ) => {
          currentInFlight += 1;
          if (currentInFlight > maxObservedInFlight) maxObservedInFlight = currentInFlight;
          const makePart = () => {
            const slice = source.subarray(
              params.offset,
              Math.min(totalSize, params.offset + params.maxBytes),
            );
            const nextOffset = params.offset + slice.byteLength;
            return {
              size: totalSize,
              revision: "rev-42",
              data: toBase64(slice),
              nextOffset,
              done: nextOffset === totalSize,
            };
          };
          if (params.offset === 0) {
            currentInFlight -= 1;
            return Promise.resolve(makePart());
          }
          return new Promise((resolve, reject) => {
            pendingByOffset.set(params.offset, {
              maxBytes: params.maxBytes,
              resolve: () => {
                currentInFlight -= 1;
                pendingByOffset.delete(params.offset);
                resolve(makePart());
              },
              reject: (err) => {
                currentInFlight -= 1;
                pendingByOffset.delete(params.offset);
                reject(err);
              },
            });
          });
        },
      );

      const receivedChunks: Uint8Array[] = [];
      const progressEvents: { received: number; total: number }[] = [];
      const downloadPromise = downloadFile(
        { call } as never,
        "/builds/app.tar.gz",
        async (bytes) => {
          receivedChunks.push(bytes.slice());
        },
        { onProgress: (p) => progressEvents.push(p) },
      );

      // Let probe chunk finish and sliding window fill up to concurrency = 6.
      await vi.waitFor(() => {
        expect(pendingByOffset.size).toBe(6);
      });
      expect(maxObservedInFlight).toBe(6);
      // Probe chunk 0 is written; chunks 1..6 are in flight.
      expect(receivedChunks).toHaveLength(1);

      // Resolve chunks 5, 3, 6, 2 OUT OF ORDER before chunk 1 resolves:
      // none of them may be written to `write()` ahead of chunk 1!
      pendingByOffset.get(5 * chunkSize)!.resolve(undefined);
      pendingByOffset.get(3 * chunkSize)!.resolve(undefined);
      pendingByOffset.get(6 * chunkSize)!.resolve(undefined);
      pendingByOffset.get(2 * chunkSize)!.resolve(undefined);
      await Promise.resolve();
      await Promise.resolve();
      expect(receivedChunks).toHaveLength(1);

      // Nor should slots 7 & 8 be issued yet while slot 1 is still holding the 6-slot window!
      expect(pendingByOffset.has(7 * chunkSize)).toBe(false);

      // Now resolve chunk 1 and chunk 4 -> window drains 1, 2, 3, 4, 5, 6 in exact order and issues 7 & 8!
      pendingByOffset.get(1 * chunkSize)!.resolve(undefined);
      pendingByOffset.get(4 * chunkSize)!.resolve(undefined);

      await vi.waitFor(() => {
        expect(pendingByOffset.has(7 * chunkSize)).toBe(true);
        expect(pendingByOffset.has(8 * chunkSize)).toBe(true);
      });

      // Resolve chunk 8 before chunk 7 (again out of order).
      pendingByOffset.get(8 * chunkSize)!.resolve(undefined);
      await Promise.resolve();
      pendingByOffset.get(7 * chunkSize)!.resolve(undefined);

      await downloadPromise;

      expect(receivedChunks).toHaveLength(totalChunks);
      const assembled = new Uint8Array(totalSize);
      let cursor = 0;
      for (const part of receivedChunks) {
        assembled.set(part, cursor);
        cursor += part.byteLength;
      }
      expect(cursor).toBe(totalSize);
      expect(Buffer.compare(Buffer.from(assembled), Buffer.from(source))).toBe(0);
      expect(progressEvents.at(-1)).toEqual({ received: totalSize, total: totalSize });
      for (let i = 1; i < progressEvents.length; i += 1) {
        expect(progressEvents[i]!.received).toBeGreaterThan(progressEvents[i - 1]!.received);
      }
    });

    it("aborts immediately while concurrent window requests are in flight and never writes late chunks", async () => {
      const chunkSize = 524_288;
      const totalSize = chunkSize * 5;
      const controller = new AbortController();
      const pendingResolvers: (() => void)[] = [];

      const call = vi.fn(
        (_method: string, params: { offset: number; maxBytes: number }) => {
          const makePart = () => {
            const len = Math.min(params.maxBytes, totalSize - params.offset);
            const nextOffset = params.offset + len;
            return {
              size: totalSize,
              revision: "v1",
              data: toBase64(new Uint8Array(len).fill(7)),
              nextOffset,
              done: nextOffset === totalSize,
            };
          };
          if (params.offset === 0) return Promise.resolve(makePart());
          return new Promise((resolve) => {
            pendingResolvers.push(() => resolve(makePart()));
          });
        },
      );

      let writeCalls = 0;
      const promise = downloadFile(
        { call } as never,
        "/large.bin",
        () => {
          writeCalls += 1;
        },
        { signal: controller.signal },
      );

      await vi.waitFor(() => {
        expect(pendingResolvers).toHaveLength(4);
      });
      expect(writeCalls).toBe(1);

      controller.abort();
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });

      // Late responses arriving after abort must be silently dropped without calling `write`.
      for (const finish of pendingResolvers) finish();
      await Promise.resolve();
      await Promise.resolve();
      expect(writeCalls).toBe(1);
    });
  });

  describe("D2. HostLink pipelined saved-token access.unlock + machine.info handshake", () => {
    const links: HostLink[] = [];
    afterEach(() => {
      for (const l of links.splice(0)) l.stop();
    });

    it("pipelines saved-token access.unlock alongside machine.info in 1 RTT and enforces locked gating on invalid tokens", async () => {
      type Frame = { id: number; method: string; params: Record<string, unknown> };
      class HandshakeSocket implements SocketLike {
        readyState = 1;
        onopen: SocketLike["onopen"] = null;
        onclose: SocketLike["onclose"] = null;
        onerror: SocketLike["onerror"] = null;
        onmessage: SocketLike["onmessage"] = null;
        readonly sent: Frame[] = [];
        send(data: string) {
          this.sent.push(JSON.parse(data) as Frame);
        }
        close() {
          this.readyState = 3;
          this.onclose?.({});
        }
        resolve(id: number, result: unknown) {
          this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
        }
        reject(id: number, error: RpcError) {
          this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, error: error.toObject() }) });
        }
      }

      let storedToken: string | undefined = "saved-tok-1";
      const sockets: HandshakeSocket[] = [];
      const link = new HostLink({
        url: "ws://locked-host",
        heartbeatMs: 0,
        accessToken: {
          load: () => storedToken,
          save: (tok) => {
            storedToken = tok;
          },
        },
        createSocket: () => {
          const s = new HandshakeSocket();
          sockets.push(s);
          return s;
        },
      });
      links.push(link);

      link.start();
      sockets[0]!.onopen?.({});

      // Both `access.unlock` and `machine.info` are pipelined immediately in the same outgoing burst (1 RTT)!
      expect(sockets[0]!.sent.map((f) => f.method)).toEqual(["access.unlock", "machine.info"]);
      sockets[0]!.resolve(sockets[0]!.sent[1]!.id, {
        machineId: "m1",
        hostname: "Mac",
        platform: "darwin",
        hostVersion: "2.0",
        agents: [],
        locked: true,
      });
      sockets[0]!.resolve(sockets[0]!.sent[0]!.id, {
        token: "refreshed-tok-2",
        expiresAt: Date.now() + 86_400_000,
      });
      await new Promise((r) => setTimeout(r, 0));

      expect(link.status).toBe("online");
      expect(storedToken).toBe("refreshed-tok-2");

      // Reconnect when token was revoked on host -> must gate strictly at `locked` and wipe bad token!
      link.reconnectNow(true);
      sockets[1]!.onopen?.({});
      expect(sockets[1]!.sent.map((f) => f.method)).toEqual(["access.unlock", "machine.info"]);
      sockets[1]!.resolve(sockets[1]!.sent[1]!.id, {
        machineId: "m1",
        hostname: "Mac",
        platform: "darwin",
        hostVersion: "2.0",
        agents: [],
        locked: true,
      });
      sockets[1]!.reject(sockets[1]!.sent[0]!.id, RpcError.app("locked", "invalid token"));
      await new Promise((r) => setTimeout(r, 0));

      expect(link.status).toBe("locked");
      expect(storedToken).toBeUndefined();
      await expect(link.call("projects.list", { limit: 5 })).rejects.toMatchObject({ appCode: "locked" });
    });
  });

  describe("E. ls_retracted turn retraction & WeakMap metadata synchronization", () => {
    it("retracts turns via targetTurnCount / dropTurns, purges retracted subagent WeakMap caches, preserves snapshot immutability, and streams follow-up turns cleanly", () => {
      let seq = 0;
      const ev = (update: SessionUpdate, ts = 5_000 + seq * 100): SessionEvent => ({
        sessionId: "s-retract",
        seq: ++seq,
        ts,
        update,
      });

      const beforeRetract = applyEvents(emptyView("s-retract"), [
        // Turn 1 (retained, with nested subagent + plan mode)
        ev({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("First turn") }),
        ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t1", mode: "plan" }),
        ev({
          sessionUpdate: "tool_call",
          toolCallId: "sub-1",
          title: "Subagent 1",
          kind: "other",
          status: "in_progress",
          detail: { type: "subagent", action: "spawn" },
        }),
        ev({
          sessionUpdate: "tool_call",
          parentToolCallId: "sub-1",
          toolCallId: "leaf-1",
          title: "Read 1",
          kind: "read",
          status: "completed",
        }),
        ev({ sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed" }),
        ev({ sessionUpdate: "ls_message", role: "agent", messageId: "a1", content: [text("Answer 1")] }),
        ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "end_turn" }),

        // Turn 2 (finished, will be retracted)
        ev({ sessionUpdate: "user_message_chunk", messageId: "u2", content: text("Second turn") }),
        ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t2", mode: "swarm" }),
        ev({
          sessionUpdate: "tool_call",
          toolCallId: "sub-2",
          title: "Subagent 2",
          kind: "other",
          status: "in_progress",
          detail: { type: "subagent", action: "spawn" },
        }),
        ev({
          sessionUpdate: "tool_call",
          parentToolCallId: "sub-2",
          toolCallId: "leaf-2",
          title: "Edit 2",
          kind: "edit",
          status: "completed",
        }),
        ev({ sessionUpdate: "tool_call_update", toolCallId: "sub-2", status: "completed" }),
        ev({ sessionUpdate: "ls_message", role: "agent", messageId: "a2", content: [text("Answer 2")] }),
        ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "t2", stopReason: "cancelled" }),

        // Turn 3 (active streaming turn with pending permission & plan, will be retracted)
        ev({ sessionUpdate: "user_message_chunk", messageId: "u3", content: text("Third turn") }),
        ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t3" }),
        ev({ sessionUpdate: "plan", entries: [{ content: "temp step", priority: "high", status: "in_progress" }] }),
        ev({ sessionUpdate: "agent_message_chunk", messageId: "a3", content: text("Partial...") }),
        ev({
          sessionUpdate: "ls_permission",
          requestId: "req-3",
          title: "Run rm?",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        }),
      ]);

      const beforeJson = JSON.stringify(beforeRetract);
      expect(beforeRetract.turnBreaks).toEqual(["a1", "a2"]);
      expect(beforeRetract.turnModes).toEqual({ u1: "plan", u2: "swarm" });
      expect(beforeRetract.turnActive).toBe(true);
      expect(beforeRetract.permissions).toHaveLength(1);
      expect(findTool(beforeRetract, "leaf-2")).toMatchObject({ id: "leaf-2", status: "completed" });

      // Code-only rewind leaves conversation timeline untouched.
      const afterCodeOnly = applyEvent(
        beforeRetract,
        ev({ sessionUpdate: "ls_retracted", targetTurnCount: 1, dropTurns: 2, mode: "code" }),
      );
      expect(afterCodeOnly.items).toBe(beforeRetract.items);

      // Conversation retraction back to 1 turn (`targetTurnCount: 1, dropTurns: 2`),
      // plus an immediate new turn in the SAME `applyEvents` batch!
      const retractedOnly = applyEvent(
        beforeRetract,
        ev({ sessionUpdate: "ls_retracted", targetTurnCount: 1, dropTurns: 2, mode: "conversation", reason: "thread_reverted" }),
      );

      expect(retractedOnly.items.map((it) => it.id)).toEqual(["u1", "sub-1", "a1"]);
      expect(retractedOnly.index).toEqual({ u1: 0, "sub-1": 1, a1: 2 });
      expect(retractedOnly.turnBreaks).toEqual(["a1"]);
      expect(Object.keys(retractedOnly.turnDurations ?? {})).toEqual(["a1"]);
      expect(retractedOnly.turnModes).toEqual({ u1: "plan" });
      expect(retractedOnly.turnActive).toBe(false);
      expect(retractedOnly.state).toBe("idle");
      expect(retractedOnly.permissions).toEqual([]);
      expect(retractedOnly.planId).toBeUndefined();
      expect(unchangedTimelinePrefix(beforeRetract.items, retractedOnly.items, 3)).toBe(true);
      expect(unchangedTimelinePrefix(beforeRetract.items, retractedOnly.items, 4)).toBe(false);

      // Retracted subagent tools are completely purged from WeakMap caches, while retained ones still resolve,
      // and earlier `beforeRetract` snapshot remains 100% immutable!
      expect(findTool(retractedOnly, "leaf-1")).toMatchObject({ id: "leaf-1", status: "completed" });
      expect(findTool(retractedOnly, "sub-2")).toBeUndefined();
      expect(findTool(retractedOnly, "leaf-2")).toBeUndefined();
      expect(JSON.stringify(beforeRetract)).toBe(beforeJson);
      expect(findTool(beforeRetract, "leaf-2")).toMatchObject({ id: "leaf-2", status: "completed" });

      // Follow-up turn streamed right after retraction (and same-batch retraction + new turn) works seamlessly.
      const resumed = applyEvents(beforeRetract, [
        ev({ sessionUpdate: "ls_retracted", dropTurns: 2 }),
        ev({ sessionUpdate: "user_message_chunk", messageId: "u2-new", content: text("Fresh second turn") }),
        ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t2-new" }),
        ev({ sessionUpdate: "agent_message_chunk", messageId: "a2-new", content: text("Clean reply") }),
        ev({ sessionUpdate: "ls_message_done", messageId: "a2-new", role: "agent" }),
        ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "t2-new", stopReason: "end_turn" }),
      ]);
      expect(resumed.items.map((it) => it.id)).toEqual(["u1", "sub-1", "a1", "u2-new", "a2-new"]);
      expect(resumed.turnBreaks).toEqual(["a1", "a2-new"]);
    });

    it("handles imported turns without turnBreaks, paginated dropTurns, unsent local draft preservation, and O(1) 0-historical-read tail retraction", () => {
      let seq = 0;
      const ev = (update: SessionUpdate, ts = 9_000 + seq * 10): SessionEvent => ({
        sessionId: "s-retract-imported",
        seq: ++seq,
        ts,
        update,
      });

      // 2 imported turns (no `ls_turn`, so no `turnBreaks`) + 1 live turn WITH `turnBreaks` + 1 failed local draft.
      let mixed = applyEvents(emptyView("s-retract-imported"), [
        ev({ sessionUpdate: "ls_message", role: "user", messageId: "imp-u1", content: [text("Imported 1")] }),
        ev({ sessionUpdate: "ls_message", role: "agent", messageId: "imp-a1", content: [text("Imported reply 1")] }),
        ev({ sessionUpdate: "ls_message", role: "user", messageId: "imp-u2", content: [text("Imported 2")] }),
        ev({ sessionUpdate: "ls_message", role: "agent", messageId: "imp-a2", content: [text("Imported reply 2")] }),
        ev({ sessionUpdate: "user_message_chunk", messageId: "live-u3", content: text("Live 3") }),
        ev({ sessionUpdate: "ls_turn", state: "started", turnId: "live-t3" }),
        ev({ sessionUpdate: "ls_message", role: "agent", messageId: "live-a3", content: [text("Live reply 3")] }),
        ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "live-t3", stopReason: "end_turn" }),
      ]);
      expect(mixed.turnBreaks).toEqual(["live-a3"]);
      mixed = addOptimisticMessage(mixed, "draft-1", [text("Unsent draft")], 9_999);
      mixed = markMessageFailed(mixed, "draft-1", "offline");

      // Retract 2 turns (`targetTurnCount: 1, dropTurns: 2`) -> keeps Imported Turn 1 + re-anchored failed draft!
      const mixedRetracted = applyEvent(
        mixed,
        ev({ sessionUpdate: "ls_retracted", targetTurnCount: 1, dropTurns: 2, mode: "both" }),
      );
      expect(mixedRetracted.items.map((it) => it.id)).toEqual(["imp-u1", "imp-a1", "local-draft-1"]);
      expect(mixedRetracted.items[2]).toMatchObject({
        kind: "user",
        id: "local-draft-1",
        failed: true,
        localAfterId: "imp-a1",
      });
      expect(mixedRetracted.turnBreaks).toBeUndefined();

      // Paginated view (`startSeq > 0`) drops `dropTurns` from loaded tail even when `targetTurnCount` exceeds loaded window.
      const paginated: SessionView = {
        ...applyEvents(emptyView("s-paged"), [
          ev({ sessionUpdate: "user_message_chunk", messageId: "p-u49", content: text("Turn 49") }),
          ev({ sessionUpdate: "ls_turn", state: "started" }),
          ev({ sessionUpdate: "ls_message", role: "agent", messageId: "p-a49", content: [text("Reply 49")] }),
          ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
          ev({ sessionUpdate: "user_message_chunk", messageId: "p-u50", content: text("Turn 50") }),
          ev({ sessionUpdate: "ls_turn", state: "started" }),
          ev({ sessionUpdate: "ls_message", role: "agent", messageId: "p-a50", content: [text("Reply 50")] }),
          ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
        ]),
        startSeq: 400,
      };
      const pagedRetracted = applyEvent(
        paginated,
        ev({ sessionUpdate: "ls_retracted", targetTurnCount: 49, dropTurns: 1 }),
      );
      expect(pagedRetracted.startSeq).toBe(400);
      expect(pagedRetracted.items.map((it) => it.id)).toEqual(["p-u49", "p-a49"]);

      // `targetTurnCount: 0` clears all server history and resets `startSeq` to 0.
      const cleared = applyEvent(pagedRetracted, ev({ sessionUpdate: "ls_retracted", targetTurnCount: 0 }));
      expect(cleared.startSeq).toBe(0);
      expect(cleared.items).toEqual([]);
    });
  });
});
