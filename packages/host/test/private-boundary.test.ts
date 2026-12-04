import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  assertByteLengthWithin,
  isPrivateBoundaryError,
  parseWithBoundary,
  PrivateBoundaryError,
  PrivateCircuitBreaker,
  readBoundedResponseText,
  verifySqliteTableColumns,
} from "../src/drivers/private-boundary.js";
import {
  desktopIpcBreaker,
  interruptThroughDesktop,
  MAX_IPC_FRAME_BYTES,
  resetDesktopIpcBreaker,
  steerThroughDesktop,
} from "../src/drivers/codex/desktop-ipc.js";
import {
  ANTIGRAVITY_ACP_TARGETS,
  antigravityDesktopBreaker,
  AntigravityDriver,
  callLanguageServer,
  MAX_ANTIGRAVITY_HTTP_BYTES,
  readHubDescriptor,
  resetAntigravityDesktopBoundary,
} from "../src/drivers/acp/antigravity.js";
import type { DriverHost } from "../src/drivers/types.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  resetDesktopIpcBreaker();
  resetAntigravityDesktopBoundary();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function encodeFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

describe("private-boundary primitives", () => {
  it("enforces byte caps, streaming response limits, and Zod schema guards", async () => {
    expect(() => assertByteLengthWithin(100, 64, "demo", "frame")).toThrow(PrivateBoundaryError);
    try {
      assertByteLengthWithin(100, 64, "demo", "frame");
    } catch (error) {
      expect(isPrivateBoundaryError(error, "payload_too_large")).toBe(true);
    }

    // Content-Length header ceiling check
    const oversizedHeader = new Response("small", { headers: { "content-length": "9999" } });
    await expect(readBoundedResponseText(oversizedHeader, 128, "demo")).rejects.toMatchObject({
      code: "payload_too_large",
    });

    // Streaming body ceiling check (without Content-Length)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(80));
        controller.enqueue(new Uint8Array(80));
        controller.close();
      },
    });
    await expect(readBoundedResponseText(new Response(stream), 100, "demo")).rejects.toMatchObject({
      code: "payload_too_large",
    });

    // Schema guard
    const schema = z.object({ id: z.string(), count: z.number().int() });
    expect(parseWithBoundary(schema, { id: "a", count: 2 }, "demo", "item")).toEqual({ id: "a", count: 2 });
    await expect(
      Promise.resolve().then(() => parseWithBoundary(schema, { id: 123 }, "demo", "item")),
    ).rejects.toMatchObject({ code: "schema_drift" });
  });

  it("verifies SQLite columns via PRAGMA table_info before SELECT", () => {
    const db = new DatabaseSync(":memory:");
    cleanups.push(() => db.close());
    db.exec("CREATE TABLE items (id TEXT, title TEXT)");

    expect(verifySqliteTableColumns(db, "items", ["id", "title"], "demo")).toMatchObject({ ok: true });
    expect(verifySqliteTableColumns(db, "items", ["id", "missing_col"], "demo")).toMatchObject({
      ok: false,
      missing: ["missing_col"],
    });
    expect(verifySqliteTableColumns(db, "nonexistent", ["id"], "demo")).toMatchObject({ ok: false });
  });

  it("trips circuit breaker on consecutive failures, honors cooldown, and recovers on probe success", async () => {
    let now = 1000;
    const degraded: unknown[] = [];
    const recovered: string[] = [];
    const breaker = new PrivateCircuitBreaker({
      name: "demo-ipc",
      failureThreshold: 2,
      cooldownMs: 5000,
      now: () => now,
      onDegrade: (event) => degraded.push(event),
      onRecover: (name) => recovered.push(name),
    });

    await expect(breaker.guard(async () => { throw new Error("drift-1"); })).rejects.toThrow("drift-1");
    expect(breaker.isOpen()).toBe(false);
    await expect(breaker.guard(async () => { throw new Error("drift-2"); })).rejects.toThrow("drift-2");
    expect(breaker.isOpen()).toBe(true);
    expect(degraded).toHaveLength(1);

    // While open, fast-fails without executing operation.
    let ran = false;
    await expect(breaker.guard(async () => { ran = true; return "ok"; })).rejects.toMatchObject({ code: "circuit_open" });
    expect(ran).toBe(false);

    // After cooldown, half-open probe succeeds and recovers.
    now += 5001;
    expect(breaker.isOpen()).toBe(false);
    expect(await breaker.guard(async () => "ok")).toBe("ok");
    expect(recovered).toEqual(["demo-ipc"]);
  });
});

describe.skipIf(process.platform === "win32")("codex/desktop-ipc private boundary", () => {
  async function startMockBus(onRequest: (socket: import("node:net").Socket, frame: Record<string, unknown>) => void): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "lsh-codex-ipc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = join(dir, "ipc.sock");
    const server = createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readUInt32LE(0);
          if (buf.length < 4 + len) return;
          const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as Record<string, unknown>;
          buf = buf.subarray(4 + len);
          onRequest(socket, msg);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return sockPath;
  }

  it("rejects oversized IPC frame declarations (> 4 MiB) BEFORE buffering and trips breaker after repeated drift", async () => {
    const sockPath = await startMockBus((socket) => {
      // Send ONLY the 4-byte length header declaring MAX_IPC_FRAME_BYTES + 1 (no body needed!).
      const badHeader = Buffer.alloc(4);
      badHeader.writeUInt32LE(MAX_IPC_FRAME_BYTES + 1, 0);
      socket.write(badHeader);
    });

    for (let i = 0; i < 3; i += 1) {
      await expect(interruptThroughDesktop(sockPath, "th-1", "turn-1")).rejects.toMatchObject({
        code: "payload_too_large",
      });
    }
    expect(desktopIpcBreaker.isOpen()).toBe(true);
    await expect(interruptThroughDesktop(sockPath, "th-1", "turn-1")).rejects.toMatchObject({
      code: "circuit_open",
    });
  });

  it("rejects schema-drifted IPC response frames via Zod boundary", async () => {
    const sockPath = await startMockBus((socket, req) => {
      socket.write(encodeFrame({ type: "response", requestId: req.requestId, resultType: "unexpected-enum" }));
    });
    await expect(interruptThroughDesktop(sockPath, "th-1", "turn-1")).rejects.toMatchObject({
      code: "schema_drift",
    });
  });

  it("accepts valid initialize -> discovery -> interrupt flow", async () => {
    const methods: string[] = [];
    const sockPath = await startMockBus((socket, req) => {
      methods.push(String(req.method));
      if (req.method === "initialize") {
        socket.write(encodeFrame({ type: "response", requestId: req.requestId, resultType: "success", result: { clientId: "c-1" } }));
      } else if (req.method === "thread-owner-discovery") {
        socket.write(encodeFrame({ type: "response", requestId: req.requestId, resultType: "success", handledByClientId: "win-1" }));
      } else {
        socket.write(encodeFrame({ type: "response", requestId: req.requestId, resultType: "success", result: {} }));
      }
    });

    await expect(interruptThroughDesktop(sockPath, "th-1", "turn-1")).resolves.toBeUndefined();
    expect(methods).toEqual(["initialize", "thread-owner-discovery", "thread-follower-interrupt-turn"]);
    expect(desktopIpcBreaker.isOpen()).toBe(false);
  });
});

describe("acp/antigravity private boundary & win32-arm64 guard", () => {
  it("removes the unverified win32-arm64 duplicated x64 hash target", () => {
    expect(ANTIGRAVITY_ACP_TARGETS["win32-arm64"]).toBeUndefined();
    expect(ANTIGRAVITY_ACP_TARGETS["win32-x64"]?.sha256).toBeTruthy();
  });

  it("enforces 16 MiB HTTP cap, Zod response schema, and circuit breaker in callLanguageServer", async () => {
    // 1. Oversized Content-Length rejected with payload_too_large.
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("{}", { status: 200, headers: { "content-length": String(MAX_ANTIGRAVITY_HTTP_BYTES + 1) } }),
    );
    await expect(
      callLanguageServer({ httpPort: 9999, csrfToken: "tok" }, "GetCascadeTrajectorySteps", {}),
    ).rejects.toMatchObject({ code: "payload_too_large" });

    // 2. Schema drift (`steps` is not an array) rejected with schema_drift.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ steps: "corrupted-upstream-shape" }), { status: 200 }),
    );
    await expect(
      callLanguageServer({ httpPort: 9999, csrfToken: "tok" }, "GetCascadeTrajectorySteps", {}),
    ).rejects.toMatchObject({ code: "schema_drift" });
    await expect(
      callLanguageServer({ httpPort: 9999, csrfToken: "tok" }, "GetCascadeTrajectorySteps", {}),
    ).rejects.toMatchObject({ code: "schema_drift" });

    // 3rd boundary failure trips the circuit breaker open -> subsequent call degrades cleanly with circuit_open.
    expect(antigravityDesktopBreaker.isOpen()).toBe(true);
    await expect(
      callLanguageServer({ httpPort: 9999, csrfToken: "tok" }, "GetCascadeTrajectorySteps", {}),
    ).rejects.toMatchObject({ code: "circuit_open" });
  });

  it("verifies conversation_summaries.db via PRAGMA table_info and degrades cleanly to ACP-only on column drift", () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-agy-db-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, ".gemini", "antigravity");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "conversation_summaries.db");

    // Create a drifted table missing `workspace_uris` and `killed`.
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT)");
    db.close();

    const logs: string[] = [];
    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { HOME: root, PATH: "", ANTIGRAVITY_APP_DATA_DIR: dataDir },
    });
    const internal = driver as unknown as {
      host: DriverHost;
      desktopMode: boolean;
      desktopRows: () => Map<string, unknown> | undefined;
    };
    internal.host = {
      sessionSeen: () => {},
      update: () => {},
      follow: async () => {},
      detached: () => {},
      queue: () => {},
      removed: () => {},
      tasks: () => [],
      desktop: () => undefined,
      state: () => ({ get: () => undefined, set: () => {} }),
      log: (msg) => logs.push(msg),
    };
    internal.desktopMode = true;

    const rows = internal.desktopRows();
    expect(rows).toBeUndefined();
    expect(antigravityDesktopBreaker.isOpen()).toBe(true);
    expect(internal.desktopMode).toBe(false);
    expect(logs.some((line) => line.includes("switching to ACP-only mode"))).toBe(true);
  });

  it("validates hub descriptor JSON against Zod boundary", () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-agy-hub-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const badPath = join(root, "hub_8080.json");
    writeFileSync(badPath, JSON.stringify({ httpPort: 8080, pid: process.pid, csrfToken: "   " }));
    chmodSync(badPath, 0o600);
    expect(readHubDescriptor(badPath, 8080)).toBeUndefined();

    const goodPath = join(root, "hub_8081.json");
    writeFileSync(goodPath, JSON.stringify({ httpPort: 8081, pid: process.pid, csrfToken: "valid-token", lsVersion: "1.4.0" }));
    chmodSync(goodPath, 0o600);
    expect(readHubDescriptor(goodPath, 8081)).toMatchObject({ httpPort: 8081, pid: process.pid, csrfToken: "valid-token", lsVersion: "1.4.0" });

    // Nullable optional fields (protobuf-JSON null) must not trip schema_drift.
    const nullablePath = join(root, "hub_8082.json");
    writeFileSync(nullablePath, JSON.stringify({ httpPort: 8082, pid: process.pid, csrfToken: "valid-token", lsVersion: null }));
    chmodSync(nullablePath, 0o600);
    expect(readHubDescriptor(nullablePath, 8082)).toMatchObject({ httpPort: 8082, pid: process.pid, csrfToken: "valid-token" });
  });

  it("accepts protobuf-JSON null optional fields in LanguageServer responses and recovers desktopMode after cooldown", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ steps: null, trajectorySummaries: null }), { status: 200 }),
    );
    const res = await callLanguageServer({ httpPort: 9999, csrfToken: "tok" }, "GetCascadeTrajectorySteps", {});
    expect(res).toEqual({ steps: null, trajectorySummaries: null });

    // Degrade via column drift, then repair DB + reset breaker cooldown -> desktopRows recovers desktopMode.
    const root = mkdtempSync(join(tmpdir(), "lsh-agy-recover-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, ".gemini", "antigravity");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "conversation_summaries.db");
    let db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT)");
    db.close();

    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { HOME: root, PATH: "", ANTIGRAVITY_APP_DATA_DIR: dataDir },
    });
    const internal = driver as unknown as {
      desktopMode: boolean;
      desktopRows: () => Map<string, unknown> | undefined;
    };
    internal.desktopMode = true;
    expect(internal.desktopRows()).toBeUndefined();
    expect(internal.desktopMode).toBe(false);
    expect(antigravityDesktopBreaker.isOpen()).toBe(true);

    // Repair table and simulate cooldown elapsed.
    db = new DatabaseSync(dbPath);
    db.exec("DROP TABLE conversation_summaries");
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, last_modified_time INTEGER, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT, killed INTEGER)",
    );
    db.close();
    antigravityDesktopBreaker.reset();

    expect(internal.desktopRows()).toBeDefined();
    expect(internal.desktopMode).toBe(true);
  });

  it("accepts null initialize.result and null/empty handledByClientId in Codex desktop IPC without schema_drift", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-codex-null-"));
    const socketPath = join(dir, "ipc.sock");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const server = createServer((conn) => {
      let buf = Buffer.alloc(0);
      conn.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readUInt32LE(0);
          if (buf.length < 4 + len) return;
          const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as { requestId: string; method?: string };
          buf = buf.subarray(4 + len);
          let payload: Record<string, unknown>;
          if (msg.method === "initialize") {
            payload = { type: "response", requestId: msg.requestId, resultType: "success", result: null, handledByClientId: null };
          } else if (msg.method === "thread-owner-discovery") {
            payload = { type: "response", requestId: msg.requestId, resultType: "success", handledByClientId: "" };
          } else {
            payload = { type: "response", requestId: msg.requestId, resultType: "success", result: { ok: true } };
          }
          const body = Buffer.from(JSON.stringify(payload), "utf8");
          const head = Buffer.alloc(4);
          head.writeUInt32LE(body.length, 0);
          conn.write(Buffer.concat([head, body]));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(() => server.close());

    await expect(
      steerThroughDesktop(socketPath, "thread-null", "turn-1", [{ type: "text", text: "hi" }]),
    ).resolves.toBeUndefined();
    expect(desktopIpcBreaker.isOpen()).toBe(false);
  });
});
