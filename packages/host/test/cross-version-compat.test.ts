import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  __setForceNobleCryptoForTests,
  channelKeys,
  createIdentity,
  ephemeralKey,
  RPC_METHOD_NOT_FOUND,
  RpcError,
  RpcPeer,
  SecureChannel,
  sessionUpdateSchema,
  sign,
  toBase64,
  verifySignature,
  type ContentBlock,
  type SessionEvent,
  type SessionSummary,
} from "@linkshell/wire";
import {
  applyEvents,
  downloadFile,
  emptyView,
  formatActionError,
  HostLink,
  isFeatureUnsupportedError,
  trimViewForSnapshot,
  type SocketLike,
} from "../../client-core/src/index.js";
import type { AgentDriver, DiscoveredSession, DriverHost, HistoryItem } from "../src/drivers/types.js";
import type { DriverBehavior } from "../src/drivers/behavior.js";
import { transcriptLine } from "../src/drivers/claude/transcript.js";
import { configOptions, type CodexModel } from "../src/drivers/codex/settings.js";
import { isRemoteHostOnlySdp } from "../src/direct.js";
import { startHost, type RunningHost } from "../src/host.js";
import { HostStore } from "../src/store.js";

// ── Exact 3b56fc68 (cli-v0.10.178) strict client & host Zod schemas ──────────
// Copied verbatim from `git show 3b56fc68:packages/wire/src/{updates,model,rpc}.ts`
// so tests prove unmodified 3b56fc68 clients/hosts never suffer a Zod parse error.

const v3b56_sessionConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  type: z.enum(["select", "boolean"]).optional(),
  category: z.enum(["model", "model_config", "mode", "effort", "other"]).default("other"),
  current: z.string(),
  values: z.array(
    z.object({
      value: z.string(),
      name: z.string(),
      description: z.string().optional(),
      group: z.string().optional(),
    }),
  ),
});

const v3b56_textBlock = z.object({ type: z.literal("text"), text: z.string() });
const v3b56_contentBlock = z.union([v3b56_textBlock, z.object({ type: z.string() }).passthrough()]);

const v3b56_sessionUpdateSchema = z.discriminatedUnion("sessionUpdate", [
  z.object({
    sessionUpdate: z.literal("ls_message"),
    messageId: z.string(),
    role: z.enum(["user", "agent", "thought", "session"]),
    parentToolCallId: z.string().optional(),
    content: z.array(v3b56_contentBlock).optional(),
  }),
  z.object({
    sessionUpdate: z.literal("user_message_chunk"),
    messageId: z.string(),
    content: v3b56_contentBlock,
    clientMessageId: z.string().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("agent_message_chunk"),
    phase: z.enum(["commentary", "partial_answer", "final_answer"]).optional(),
    parentToolCallId: z.string().optional(),
    messageId: z.string(),
    content: v3b56_contentBlock,
    replace: z.boolean().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("agent_thought_chunk"),
    parentToolCallId: z.string().optional(),
    messageId: z.string(),
    content: v3b56_contentBlock,
    replace: z.boolean().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("tool_call"),
    parentToolCallId: z.string().optional(),
    toolCallId: z.string(),
    title: z.string(),
    kind: z.string().optional(),
    status: z.string().optional(),
    detail: z.unknown().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("tool_call_update"),
    parentToolCallId: z.string().optional(),
    toolCallId: z.string(),
    title: z.string().nullable().optional(),
    kind: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("session_info_update"),
    title: z.string().nullable().optional(),
    updatedAt: z.string().nullable().optional(),
    model: z.string().optional(),
    // NOTE: 3b56fc68 did NOT declare `prUrl` here; Zod z.object strips unknown keys.
  }),
  z.object({
    sessionUpdate: z.literal("usage_update"),
    accounting: z
      .object({
        id: z.string(),
        scope: z.enum(["turn", "session"]),
        model: z.string().optional(),
        timestamp: z.number().optional(),
      })
      .optional(),
    usedTokens: z.number().optional(),
    contextWindow: z.number().optional(),
    cost: z.object({ amount: z.number(), currency: z.string() }).nullable().optional(),
    tokens: z
      .object({
        totalTokens: z.number(),
        inputTokens: z.number(),
        outputTokens: z.number(),
        thoughtTokens: z.number().nullish(),
        cachedReadTokens: z.number().nullish(),
        cachedWriteTokens: z.number().nullish(),
      })
      .optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_message_done"),
    phase: z.enum(["commentary", "partial_answer", "final_answer"]).optional(),
    parentToolCallId: z.string().optional(),
    messageId: z.string(),
    role: z.enum(["agent", "thought", "user"]),
  }),
  z.object({
    sessionUpdate: z.literal("ls_config"),
    options: z.array(v3b56_sessionConfigOptionSchema),
  }),
  z.object({
    sessionUpdate: z.literal("ls_notice"),
    parentToolCallId: z.string().optional(),
    level: z.enum(["info", "warning"]),
    title: z.string(),
    detail: z.string().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_turn"),
    parentToolCallId: z.string().optional(),
    state: z.enum(["started", "ended"]),
    turnId: z.string().optional(),
    stopReason: z.string().optional(),
    mode: z.string().max(64).optional().catch(undefined),
  }),
  z.object({
    sessionUpdate: z.literal("ls_status"),
    state: z.enum(["idle", "running", "waiting", "error", "offline", "unknown"]),
    turnActive: z.boolean().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_error"),
    parentToolCallId: z.string().optional(),
    code: z.string(),
    message: z.string(),
    hint: z.string().optional(),
    retryable: z.boolean().optional(),
  }),
  // Intentionally NO `ls_retracted` branch and NO catch-all fallback, matching 3b56fc68!
]);

const v3b56_sessionEventSchema = z.object({
  sessionId: z.string(),
  seq: z.number().int().positive(),
  ts: z.number(),
  update: v3b56_sessionUpdateSchema,
});

const v3b56_sessionSummarySchema = z.object({
  id: z.string().min(1),
  agent: z.string().min(1),
  nativeId: z.string().min(1),
  title: z.string().optional(),
  preview: z.string().optional(),
  cwd: z.string(),
  state: z.enum(["idle", "running", "waiting", "error", "offline", "unknown"]),
  driver: z.enum(["desktop", "remote", "none"]).optional(),
  pendingPermissions: z.number().int().nonnegative(),
  model: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastSeq: z.number().int().nonnegative(),
  archived: z.boolean(),
  // NOTE: 3b56fc68 did NOT declare `prUrl` here.
});

// Exact 3b56fc68 host RPC param schemas (no `supportsRetract`, 1 MiB `fs.download` cap).
const v3b56_rpcParams = {
  "sessions.subscribe": z.object({
    sessionId: z.string().min(1),
    fromSeq: z.number().int().nonnegative(),
    lazyImages: z.boolean().optional(),
    latest: z.boolean().optional(),
    batchEvents: z.boolean().optional(),
  }),
  "sessions.history": z.object({
    sessionId: z.string().min(1),
    beforeSeq: z.number().int().positive(),
    lazyImages: z.boolean().optional(),
  }),
  "sessions.subagent": z.object({
    sessionId: z.string().min(1),
    toolCallId: z.string().min(1),
    lazyImages: z.boolean().optional(),
  }),
  "fs.download": z.object({
    path: z.string().min(1),
    offset: z.number().int().nonnegative().default(0),
    maxBytes: z.number().int().min(1).max(1_048_576).default(262_144),
    revision: z.string().optional(),
  }),
};

// ── Test helpers ─────────────────────────────────────────────────────────────

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  __setForceNobleCryptoForTests(false);
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeTempDir(prefix = "ls-compat-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const textBlock = (text: string): ContentBlock => ({ type: "text", text });

class CompatDriver implements AgentDriver {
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
    return { nativeId: "s-1", cwd: options.cwd, createdAt: 1000, updatedAt: 1000 };
  }
  async attach(): Promise<HistoryItem[]> {
    return [];
  }
  async detach() {}
  async prompt() {
    return "started" as const;
  }
  async cancel() {}
  async respondPermission() {}
}

function connectRemotePeer(running: RunningHost, deviceId = "old-device") {
  const receivedEvents: SessionEvent[] = [];
  const receivedBatches: SessionEvent[][] = [];
  let toHost: ((text: string) => void) | undefined;
  let hostClosed: (() => void) | undefined;
  const peer = new RpcPeer({
    send: (text) => queueMicrotask(() => toHost?.(text)),
    onNotification: (method, params) => {
      if (method === "session.event") {
        receivedEvents.push(params as SessionEvent);
      } else if (method === "session.events") {
        const batch = (params as { events: SessionEvent[] }).events;
        receivedBatches.push(batch);
        receivedEvents.push(...batch);
      }
    },
  });
  running.server.connect({
    local: false,
    deviceId,
    send: (text) => queueMicrotask(() => peer.receive(text)),
    close: () => hostClosed?.(),
    onMessage: (listener) => (toHost = listener),
    onClose: (listener) => (hostClosed = listener),
  });
  cleanups.push(() => {
    peer.close();
    hostClosed?.();
  });
  return {
    call: <T = unknown>(method: string, params: unknown = {}) => peer.request<T>(method, params, 5_000),
    receivedEvents,
    receivedBatches,
  };
}

/** Minimal in-memory WebSocket connected to an arbitrary mock RPC server (simulating a 3b56fc68 Host). */
function makeMockHostSocket(
  handler: (method: string, params: unknown) => Promise<unknown> | unknown,
): { createSocket: () => SocketLike; calls: { method: string; params: unknown }[] } {
  const calls: { method: string; params: unknown }[] = [];
  const createSocket = (): SocketLike => {
    let state = 0;
    const sock: SocketLike = {
      get readyState() {
        return state;
      },
      send(raw: string) {
        const msg = JSON.parse(raw) as { id?: number; method?: string; params?: unknown };
        if (!msg.method || msg.id === undefined) return;
        calls.push({ method: msg.method, params: msg.params });
        void Promise.resolve()
          .then(() => handler(msg.method!, msg.params))
          .then(
            (result) => {
              if (state !== 1) return;
              sock.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) });
            },
            (err: unknown) => {
              if (state !== 1) return;
              const errorObj =
                err instanceof RpcError
                  ? err.toObject()
                  : { code: -32000, message: err instanceof Error ? err.message : String(err) };
              sock.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: errorObj }) });
            },
          );
      },
      close() {
        if (state === 3) return;
        state = 3;
        queueMicrotask(() => sock.onclose?.({}));
      },
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
    };
    queueMicrotask(() => {
      if (state !== 0) return;
      state = 1;
      sock.onopen?.({});
    });
    return sock;
  };
  return { createSocket, calls };
}

// ── 1. Old Client (3b56fc68) <-> New Host ────────────────────────────────────

describe("1. Old Client (3b56fc68) <-> New Host backward compatibility", () => {
  it("never sends ls_retracted to 3b56fc68 clients (subscribe single/batched, live, history, subagent), while delivering it to opted-in clients", async () => {
    const home = makeTempDir("ls-compat-host-");
    const sid = "fake:retract-1";
    // Seed state.db on disk BEFORE starting the Host to prove cold-replayed ls_retracted is filtered too.
    const seedStore = new HostStore(join(home, "state.db"));
    seedStore.upsertSession({
      id: sid,
      agent: "fake",
      nativeId: "retract-1",
      cwd: home,
      title: "Retract Compat",
      createdAt: 1_000,
      updatedAt: 2_000,
    });
    seedStore.appendEventsBatch(sid, [
      { update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: textBlock("turn 1") }, ts: 1_001, itemId: "u1" },
      { update: { sessionUpdate: "ls_turn", state: "started", turnId: "t1" }, ts: 1_002 },
      { update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: textBlock("reply 1") }, ts: 1_003, itemId: "a1" },
      { update: { sessionUpdate: "ls_message_done", messageId: "a1", role: "agent" }, ts: 1_004 },
      { update: { sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }, ts: 1_005 },
      { update: { sessionUpdate: "user_message_chunk", messageId: "u2", content: textBlock("turn 2 to revert") }, ts: 1_006, itemId: "u2" },
      { update: { sessionUpdate: "ls_turn", state: "started", turnId: "t2" }, ts: 1_007 },
      {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "sub-1",
          title: "Subagent",
          kind: "other",
          status: "completed",
          detail: { type: "subagent", action: "spawn" },
        },
        ts: 1_008,
      },
      { update: { sessionUpdate: "agent_message_chunk", parentToolCallId: "sub-1", messageId: "sa1", content: textBlock("sub reply") }, ts: 1_009 },
      { update: { sessionUpdate: "agent_message_chunk", messageId: "a2", content: textBlock("reply 2") }, ts: 1_010, itemId: "a2" },
      { update: { sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }, ts: 1_011 },
      {
        update: {
          sessionUpdate: "ls_retracted",
          targetTurnCount: 1,
          dropTurns: 1,
          mode: "conversation",
          reason: "thread_reverted",
        },
        ts: 1_012,
      },
    ]);
    seedStore.setDriverState(sid, "imported", "1");
    seedStore.close();

    const driver = new CompatDriver();
    driver.sessions = [{ nativeId: "retract-1", cwd: home, createdAt: 1_000, updatedAt: 2_000, state: "idle" }];

    const running = await startHost({
      home,
      version: "test-compat",
      env: {},
      drivers: () => [driver],
      discoveryIntervalMs: 0,
      iceServers: false,
      startupMaintenanceDelayMs: 60_000,
      log: () => {},
    });
    cleanups.push(() => running.stop());

    // Sanity check: unmodified 3b56fc68 schema MUST reject raw ls_retracted!
    expect(
      v3b56_sessionUpdateSchema.safeParse({
        sessionUpdate: "ls_retracted",
        targetTurnCount: 1,
        dropTurns: 1,
        mode: "conversation",
        reason: "thread_reverted",
      }).success,
    ).toBe(false);

    // 1a. Old client (non-batched, omits supportsRetract)
    const oldSingle = connectRemotePeer(running, "old-single");
    await oldSingle.call("sessions.subscribe", { sessionId: sid, fromSeq: 0 });
    // 1b. Old client (batched, omits supportsRetract)
    const oldBatched = connectRemotePeer(running, "old-batched");
    await oldBatched.call("sessions.subscribe", { sessionId: sid, fromSeq: 0, batchEvents: true });
    // 1c. New client (batched, passes supportsRetract: true)
    const newClient = connectRemotePeer(running, "new-client");
    await newClient.call("sessions.subscribe", { sessionId: sid, fromSeq: 0, batchEvents: true, supportsRetract: true });

    // Also emit a live ls_retracted + a follow-up turn after subscribe!
    driver.host.update("fake", "retract-1", {
      sessionUpdate: "ls_retracted",
      targetTurnCount: 1,
      dropTurns: 0,
      mode: "conversation",
      reason: "live_revert",
    });
    driver.host.update("fake", "retract-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "a3",
      content: textBlock("after revert"),
    });
    await new Promise((r) => setTimeout(r, 40));

    // Old clients MUST receive zero ls_retracted events and pass 3b56fc68 strict schema on every event.
    expect(oldSingle.receivedEvents.length).toBeGreaterThan(0);
    expect(oldBatched.receivedEvents.length).toBeGreaterThan(0);
    for (const ev of [...oldSingle.receivedEvents, ...oldBatched.receivedEvents]) {
      expect(ev.update.sessionUpdate).not.toBe("ls_retracted");
      expect(() => v3b56_sessionEventSchema.parse(ev)).not.toThrow();
    }
    expect(oldSingle.receivedEvents.some((e) => e.update.sessionUpdate === "agent_message_chunk" && e.update.messageId === "a3")).toBe(true);
    expect(oldBatched.receivedEvents.some((e) => e.update.sessionUpdate === "agent_message_chunk" && e.update.messageId === "a3")).toBe(true);

    // New client MUST receive both persisted & live ls_retracted events and retract turn 2 in timeline!
    const newRetracts = newClient.receivedEvents.filter((e) => e.update.sessionUpdate === "ls_retracted");
    expect(newRetracts).toHaveLength(2);
    const view = applyEvents(emptyView(sid), newClient.receivedEvents);
    expect(
      view.items.some(
        (item) =>
          item.kind === "user" &&
          item.blocks.some((b) => b.type === "text" && b.text.includes("turn 2 to revert")),
      ),
    ).toBe(false);
    expect(view.items.some((item) => item.kind === "agent" && item.text.includes("reply 1"))).toBe(true);
    expect(view.items.some((item) => item.kind === "agent" && item.text.includes("after revert"))).toBe(true);

    // 1d. sessions.history without supportsRetract strips ls_retracted; with supportsRetract keeps it.
    const oldHistory = await oldSingle.call<{ events: SessionEvent[]; startSeq: number }>("sessions.history", {
      sessionId: sid,
      beforeSeq: 100,
    });
    expect(oldHistory.events.some((e) => e.update.sessionUpdate === "ls_retracted")).toBe(false);
    for (const ev of oldHistory.events) {
      expect(() => v3b56_sessionEventSchema.parse(ev)).not.toThrow();
    }
    const newHistory = await newClient.call<{ events: SessionEvent[]; startSeq: number }>("sessions.history", {
      sessionId: sid,
      beforeSeq: 100,
      supportsRetract: true,
    });
    expect(newHistory.events.some((e) => e.update.sessionUpdate === "ls_retracted")).toBe(true);

    // 1e. sessions.subagent without supportsRetract strips any ls_retracted and validates under 3b56fc68.
    const oldSub = await oldSingle.call<{ events: SessionEvent[] }>("sessions.subagent", {
      sessionId: sid,
      toolCallId: "sub-1",
    });
    expect(oldSub.events.length).toBeGreaterThan(0);
    for (const ev of oldSub.events) {
      expect(ev.update.sessionUpdate).not.toBe("ls_retracted");
      expect(() => v3b56_sessionEventSchema.parse(ev)).not.toThrow();
    }
  });

  it("validates new service_tier config options, prUrl metadata, and cost-state usage updates against strict 3b56fc68 schemas", () => {
    // 1. Codex service_tier -> ls_config
    const models: CodexModel[] = [
      {
        id: "gpt-5-pro",
        model: "gpt-5-pro",
        displayName: "GPT-5 Pro",
        defaultServiceTier: "default",
        serviceTiers: [
          { id: "default", name: "Standard", description: "Standard tier" },
          { id: "fast", name: "Fast", description: "Priority speed" },
        ],
      },
    ];
    const options = configOptions({ model: "gpt-5-pro" }, {}, models);
    expect(options.some((o) => o.id === "service_tier")).toBe(true);
    expect(() =>
      v3b56_sessionUpdateSchema.parse({ sessionUpdate: "ls_config", options }),
    ).not.toThrow();

    // 2. Claude pr-link -> session_info_update with prUrl
    const prLine = transcriptLine(
      JSON.stringify({
        type: "pr-link",
        prUrl: "https://github.com/org/repo/pull/42",
        timestamp: "2026-12-29T00:00:00Z",
      }),
    );
    expect(prLine.updates).toHaveLength(1);
    expect(() => v3b56_sessionUpdateSchema.parse(prLine.updates[0])).not.toThrow();

    // 3. SessionSummary carrying prUrl passes 3b56fc68 sessionSummarySchema (unknown key stripped cleanly)
    const summaryWithPr: SessionSummary = {
      id: "claude:abc",
      agent: "claude",
      nativeId: "abc",
      cwd: "/repo",
      state: "idle",
      pendingPermissions: 0,
      createdAt: 1000,
      updatedAt: 2000,
      lastSeq: 5,
      archived: false,
      prUrl: "https://github.com/org/repo/pull/42",
    };
    expect(() => v3b56_sessionSummarySchema.parse(summaryWithPr)).not.toThrow();

    // 4. Claude cost-state -> usage_update with cost
    const costLine = transcriptLine(
      JSON.stringify({
        type: "cost-state",
        totalCostUSD: 1.23,
        timestamp: "2026-12-29T00:00:00Z",
      }),
    );
    expect(costLine.updates).toHaveLength(1);
    expect(() => v3b56_sessionUpdateSchema.parse(costLine.updates[0])).not.toThrow();
  });
});

// ── 2. New Client <-> Old Host (3b56fc68) ────────────────────────────────────

describe("2. New Client <-> Old Host (3b56fc68) forward compatibility", () => {
  it("sends 3b56fc68-compatible params for subscribe/history/subagent and downloadFile (<= 1 MiB cap + small stride + missing method)", async () => {
    // 2a. Verify 3b56fc68 param schemas strip supportsRetract cleanly without invalid_params!
    expect(
      v3b56_rpcParams["sessions.subscribe"].safeParse({
        sessionId: "codex:1",
        fromSeq: 0,
        lazyImages: true,
        batchEvents: true,
        supportsRetract: true,
      }).success,
    ).toBe(true);
    expect(
      v3b56_rpcParams["sessions.history"].safeParse({
        sessionId: "codex:1",
        beforeSeq: 10,
        lazyImages: true,
        supportsRetract: true,
      }).success,
    ).toBe(true);
    expect(
      v3b56_rpcParams["sessions.subagent"].safeParse({
        sessionId: "codex:1",
        toolCallId: "tc-1",
        lazyImages: true,
        supportsRetract: true,
      }).success,
    ).toBe(true);

    // 2b. downloadFile against an unmodified 3b56fc68 host enforcing v3b56_rpcParams["fs.download"]
    // and capping each returned chunk to 262_144 bytes (legacy default stride).
    const payload = new Uint8Array(600_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    const requestedMaxBytes: number[] = [];

    const mockOldHostLink = {
      async call(method: string, params: unknown) {
        expect(method).toBe("fs.download");
        const parsed = v3b56_rpcParams["fs.download"].parse(params);
        requestedMaxBytes.push(parsed.maxBytes);
        const cap = Math.min(parsed.maxBytes, 262_144, payload.length - parsed.offset);
        const slice = payload.subarray(parsed.offset, parsed.offset + cap);
        const nextOffset = parsed.offset + slice.length;
        return {
          size: payload.length,
          revision: "rev-1",
          data: toBase64(slice),
          nextOffset,
          done: nextOffset === payload.length,
        };
      },
    };

    const chunks: Uint8Array[] = [];
    await downloadFile(mockOldHostLink as unknown as Pick<HostLink, "call">, "/tmp/blob.bin", (bytes) => {
      chunks.push(bytes);
    });
    expect(requestedMaxBytes[0]).toBeLessThanOrEqual(1_048_576);
    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    expect(merged.equals(Buffer.from(payload))).toBe(true);

    // 2c. downloadFile handles both raw RPC_METHOD_NOT_FOUND and HostLink's translated `host_outdated`.
    for (const err of [
      new RpcError(RPC_METHOD_NOT_FOUND, "unknown method fs.download"),
      RpcError.app("host_outdated", "old host"),
    ]) {
      await expect(
        downloadFile(
          { call: () => Promise.reject(err) } as unknown as Pick<HostLink, "call">,
          "/tmp/blob.bin",
          () => {},
        ),
      ).rejects.toThrow("尚不支持下载");
    }
  });

  it("HostLink.onOpen handles absent access.unlock (old host), unlocked host, valid token, and expired token cleanly", async () => {
    const machinePayload = {
      machineId: "m-old",
      hostname: "old-mac",
      platform: "darwin",
      hostVersion: "0.4.169",
      agents: [],
    };

    // Case A: Old host without `access.unlock` (returns RPC_METHOD_NOT_FOUND) + client holds a stale token.
    let storedToken: string | undefined = "stale-token-from-before";
    const oldHost = makeMockHostSocket((method) => {
      if (method === "access.unlock") throw new RpcError(RPC_METHOD_NOT_FOUND, "unknown method access.unlock");
      if (method === "machine.info") return machinePayload;
      if (method === "sessions.subscribe") return { session: { id: "s1", lastSeq: 0 }, startSeq: 0 };
      if (method === "git.revertHunk" || method === "git.push") {
        throw new RpcError(RPC_METHOD_NOT_FOUND, `unknown method ${method}`);
      }
      throw new RpcError(RPC_METHOD_NOT_FOUND, `unknown method ${method}`);
    });
    const linkOld = new HostLink({
      url: "ws://mock-old",
      createSocket: oldHost.createSocket,
      heartbeatMs: 0,
      accessToken: {
        load: () => storedToken,
        save: (tok) => {
          storedToken = tok;
        },
      },
    });
    cleanups.push(() => linkOld.stop());
    const onlinePromise = new Promise<void>((resolve) => {
      linkOld.onOnline(() => resolve());
    });
    linkOld.start();
    await onlinePromise;
    expect(linkOld.status).toBe("online");

    // Verify new client sends supportsRetract: true on subscribe (accepted by 3b56fc68 schema).
    await linkOld.subscribe("codex:1", () => 0);
    const subCall = oldHost.calls.find((c) => c.method === "sessions.subscribe");
    expect(subCall?.params).toMatchObject({ sessionId: "codex:1", batchEvents: true, supportsRetract: true });
    expect(v3b56_rpcParams["sessions.subscribe"].safeParse(subCall?.params).success).toBe(true);

    // Verify missing git.revertHunk and git.push map to typed `host_outdated` & localized UI error.
    for (const call of [
      () => linkOld.call("git.revertHunk", { cwd: "/repo", path: "a.ts", patch: "@@ -1 +1 @@\n-a\n+b\n" }),
      () => linkOld.call("git.push", { cwd: "/repo" }),
    ]) {
      let caught: unknown;
      try {
        await call();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RpcError);
      expect((caught as RpcError).appCode).toBe("host_outdated");
      expect(isFeatureUnsupportedError(caught)).toBe(true);
      expect(formatActionError(caught, "en")).toMatch(/older.*update/i);
      expect(formatActionError(caught, "zh")).toContain("版本较旧");
    }

    // Case B: Password-protected host with valid saved token unlocks in 1 RTT.
    let tokenB: string | undefined = "valid-token-1";
    const lockedValidHost = makeMockHostSocket((method, params) => {
      if (method === "machine.info") return { ...machinePayload, locked: true };
      if (method === "access.unlock") {
        expect(params).toEqual({ token: "valid-token-1" });
        return { token: "refreshed-token-2", expiresAt: Date.now() + 60_000 };
      }
      return {};
    });
    const linkLockedValid = new HostLink({
      url: "ws://mock-locked-ok",
      createSocket: lockedValidHost.createSocket,
      heartbeatMs: 0,
      accessToken: { load: () => tokenB, save: (t) => (tokenB = t) },
    });
    cleanups.push(() => linkLockedValid.stop());
    const onlineB = new Promise<void>((resolve) => linkLockedValid.onOnline(() => resolve()));
    linkLockedValid.start();
    await onlineB;
    expect(linkLockedValid.status).toBe("online");
    expect(tokenB).toBe("refreshed-token-2");

    // Case C: Password-protected host with rejected saved token clears token and enters "locked".
    let tokenC: string | undefined = "expired-token";
    const lockedBadHost = makeMockHostSocket((method) => {
      if (method === "machine.info") return { ...machinePayload, locked: true };
      if (method === "access.unlock") throw RpcError.app("locked", "invalid token");
      return {};
    });
    const linkLockedBad = new HostLink({
      url: "ws://mock-locked-bad",
      createSocket: lockedBadHost.createSocket,
      heartbeatMs: 0,
      accessToken: { load: () => tokenC, save: (t) => (tokenC = t) },
    });
    cleanups.push(() => linkLockedBad.stop());
    const lockedC = new Promise<void>((resolve) => {
      linkLockedBad.onStatus((status) => {
        if (status === "locked") resolve();
      });
    });
    linkLockedBad.start();
    await lockedC;
    expect(linkLockedBad.status).toBe("locked");
    expect(tokenC).toBeUndefined();
  });

  it("forward-compatibly parses unknown future sessionUpdate tags while strictly rejecting malformed known updates", () => {
    const future = sessionUpdateSchema.safeParse({
      sessionUpdate: "ls_future_v99_event",
      payload: { ok: true },
    });
    expect(future.success).toBe(true);

    // Malformed known update MUST still fail validation!
    const malformed = sessionUpdateSchema.safeParse({
      sessionUpdate: "ls_permission",
      requestId: "1",
      title: "Run",
      options: [],
    });
    expect(malformed.success).toBe(false);
  });
});

// ── 3. Wire / Crypto / ICE / state.db / Snapshot compatibility ───────────────

describe("3. Wire ICE grace period, crypto parity, state.db & snapshot compatibility", () => {
  it("classifies LAN/private host-only SDPs accurately without misclassifying WAN srflx/relay or public IP host candidates", () => {
    const lanOnlySdp = [
      "v=0",
      "a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host",
      "a=candidate:2 1 udp 2122194687 fe80::1 54322 typ host",
      "a=candidate:3 1 udp 2122129151 abcdef.local 54323 typ host",
      "a=candidate:4 1 udp 2122063615 100.88.1.5 54324 typ host",
    ].join("\r\n");
    expect(isRemoteHostOnlySdp(lanOnlySdp)).toBe(true);

    const wanSrflxSdp = [
      "v=0",
      "a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host",
      "a=candidate:2 1 udp 1686052607 203.0.113.10 41234 typ srflx raddr 192.168.1.42 rport 54321",
    ].join("\r\n");
    expect(isRemoteHostOnlySdp(wanSrflxSdp)).toBe(false);

    const publicIpv4HostSdp = [
      "v=0",
      "a=candidate:1 1 udp 2122260223 198.51.100.7 54321 typ host",
    ].join("\r\n");
    expect(isRemoteHostOnlySdp(publicIpv4HostSdp)).toBe(false);

    const publicIpv6HostSdp = [
      "v=0",
      "a=candidate:1 1 udp 2122260223 2409:8900:1234::5 54321 typ host",
    ].join("\r\n");
    expect(isRemoteHostOnlySdp(publicIpv6HostSdp)).toBe(false);

    expect(isRemoteHostOnlySdp("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n")).toBe(false);
  });

  it("interoperates native OpenSSL crypto with 3b56fc68 pure-@noble peers across SecureChannel and Ed25519", () => {
    const dev = createIdentity();
    const mach = createIdentity();
    const de = ephemeralKey();
    const me = ephemeralKey();

    __setForceNobleCryptoForTests(true);
    const oldDeviceKeys = channelKeys({
      initiator: true,
      local: dev,
      localEphemeral: de.secret,
      remoteBoxKey: mach.boxKey,
      remoteEphemeral: me.public,
    });
    const oldDeviceChannel = new SecureChannel(oldDeviceKeys);
    const oldSig = sign(dev, "linkshell-gateway-v2:nonce-3b56fc68");

    __setForceNobleCryptoForTests(false);
    const newHostKeys = channelKeys({
      initiator: false,
      local: mach,
      localEphemeral: me.secret,
      remoteBoxKey: dev.boxKey,
      remoteEphemeral: de.public,
    });
    const newHostChannel = new SecureChannel(newHostKeys);
    expect(verifySignature(dev.signKey, "linkshell-gateway-v2:nonce-3b56fc68", oldSig)).toBe(true);

    // Old @noble client -> New OpenSSL host
    __setForceNobleCryptoForTests(true);
    const fromOld = oldDeviceChannel.seal('{"jsonrpc":"2.0","id":1,"method":"machine.info","params":{}}');
    __setForceNobleCryptoForTests(false);
    expect(newHostChannel.open(fromOld)).toBe('{"jsonrpc":"2.0","id":1,"method":"machine.info","params":{}}');

    // New OpenSSL host -> Old @noble client
    const fromNew = newHostChannel.seal('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
    __setForceNobleCryptoForTests(true);
    expect(oldDeviceChannel.open(fromNew)).toBe('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
  });

  it("opens an existing 3b56fc68 state.db without migration errors and preserves on-disk compatibility", () => {
    const dir = makeTempDir("ls-compat-db-");
    const dbPath = join(dir, "state.db");

    // Seed a database using the exact 3b56fc68 DDL (before cache_size/temp_store/mmap_size pragmas).
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, native_id TEXT NOT NULL,
        title TEXT, preview TEXT, cwd TEXT NOT NULL, state TEXT NOT NULL,
        driver TEXT, pending_permissions INTEGER NOT NULL DEFAULT 0, model TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      ) WITHOUT ROWID;
      CREATE TABLE event_meta (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL,
        opens_turn INTEGER NOT NULL DEFAULT 0, tool TEXT, parent TEXT, spawns INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, seq)
      ) WITHOUT ROWID;
    `);
    const body = JSON.stringify({
      sessionUpdate: "user_message_chunk",
      messageId: "legacy-u1",
      content: { type: "text", text: "from 3b56fc68" },
    });
    legacyDb
      .prepare(
        "INSERT INTO sessions (id, agent, native_id, title, cwd, state, created_at, updated_at, last_seq, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("codex:legacy", "codex", "legacy", "Legacy Session", dir, "idle", 1000, 2000, 1, 0);
    legacyDb
      .prepare("INSERT INTO events (session_id, seq, ts, body) VALUES (?, ?, ?, ?)")
      .run("codex:legacy", 1, 1500, body);
    legacyDb
      .prepare(
        "INSERT INTO event_meta (session_id, seq, kind, bytes, opens_turn, tool, parent, spawns) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("codex:legacy", 1, "user_message_chunk", Buffer.byteLength(body), 1, null, null, 0);
    legacyDb.close();

    // Open in new HostStore, read legacy rows, append new batch + ls_retracted, and close.
    const store = new HostStore(dbPath);
    try {
      const session = store.getSession("codex:legacy");
      expect(session).toMatchObject({ id: "codex:legacy", title: "Legacy Session", lastSeq: 1 });
      expect(store.hasTurnEvents("codex:legacy")).toBe(true);
      const events = store.readEvents("codex:legacy", 0, 100);
      expect(events).toHaveLength(1);

      store.appendEventsBatch("codex:legacy", [
        { update: { sessionUpdate: "ls_turn", state: "started" }, ts: 2001 },
        { update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: textBlock("hello") }, ts: 2002 },
        { update: { sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }, ts: 2003 },
      ]);
      expect(store.getSession("codex:legacy")?.lastSeq).toBe(4);
    } finally {
      store.close();
    }

    // Re-open with raw 3b56fc68 SQL queries to prove zero schema-breaking changes.
    const verifyDb = new DatabaseSync(dbPath);
    try {
      const row = verifyDb
        .prepare("SELECT id, last_seq FROM sessions WHERE id = ?")
        .get("codex:legacy") as { id: string; last_seq: number };
      expect(row).toEqual({ id: "codex:legacy", last_seq: 4 });
      const count = verifyDb
        .prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ?")
        .get("codex:legacy") as { n: number };
      expect(count.n).toBe(4);
    } finally {
      verifyDb.close();
    }
  });

  it("trimViewForSnapshot preserves 3b56fc68 SessionView shape while advancing startSeq > 0", () => {
    const events: SessionEvent[] = [];
    for (let i = 1; i <= 20; i++) {
      events.push({
        sessionId: "codex:snap",
        seq: i,
        ts: 1000 + i,
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: `u-${i}`,
          content: textBlock(`msg ${i}`),
        },
      });
    }
    const view = applyEvents(emptyView("codex:snap"), events);
    expect(view.startSeq).toBe(0);
    expect(view.items).toHaveLength(20);

    const trimmed = trimViewForSnapshot(view, 5);
    expect(trimmed.items).toHaveLength(5);
    expect(trimmed.startSeq).toBeGreaterThan(0);
    expect(trimmed.lastSeq).toBe(20);
    expect(Object.keys(trimmed.index)).toHaveLength(5);
    for (let i = 0; i < trimmed.items.length; i++) {
      expect(trimmed.index[trimmed.items[i]!.id]).toBe(i);
    }
  });
});
