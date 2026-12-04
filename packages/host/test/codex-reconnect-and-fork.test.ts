import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RpcError, type SessionEvent, type SessionUpdate } from "@linkshell/wire";
import { CodexAppServer } from "../src/drivers/codex/app-server.js";
import { CodexDriver, supportsNativeMidTurnFork } from "../src/drivers/codex/driver.js";
import type { DriverHost } from "../src/drivers/types.js";
import { startHost, type RunningHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function waitFor(probe: () => boolean, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function makeFakeAppServerScript(options: { mode: "drop-once" | "drop-forever" | "exit-on-drop" | "version-fork"; version?: string }): string {
  const dir = mkdtempSync(join(tmpdir(), "lsh-codex-x1x3-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, "mock-codex.mjs");
  const version = options.version ?? "0.163.0";
  // Resolve ws from the host package's node_modules so the temp script can import WebSocketServer.
  const wsUrl = new URL("../node_modules/ws/wrapper.mjs", import.meta.url).href;
  const code = `#!/usr/bin/env node
import { createServer } from "node:http";
import { WebSocketServer } from ${JSON.stringify(wsUrl)};

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli ${version}\\n");
  process.exit(0);
}
if (args[0] === "features" && args[1] === "list") {
  process.stdout.write("");
  process.exit(0);
}

const listenArg = args[args.indexOf("--listen") + 1] ?? "";
const socketPath = listenArg.replace(/^unix:\\/\\//, "");
const mode = ${JSON.stringify(options.mode)};

const server = createServer();
const wss = new WebSocketServer({ server, perMessageDeflate: false });
let connectionCount = 0;
let turnStatus = mode === "version-fork" ? "completed" : "inProgress";
const threadData = {
  id: "th-live",
  cwd: "/repo",
  createdAt: 1000,
  updatedAt: 2000,
  status: { type: mode === "version-fork" ? "idle" : "active" },
  turns: [
    {
      id: "turn-1",
      status: turnStatus,
      items: [
        { type: "userMessage", id: "u-1", content: [{ type: "text", text: "keep running" }] },
        { type: "agentMessage", id: "a-1", text: "still working on sibling TUI" },
      ],
    },
  ],
};

wss.on("connection", (ws) => {
  connectionCount += 1;
  const currentConn = connectionCount;
  if (mode === "drop-forever" && currentConn > 1) {
    ws.close();
    return;
  }
  const send = (msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  };
  ws.on("message", (buf) => {
    const msg = JSON.parse(buf.toString("utf8"));
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { serverInfo: { name: "mock-codex" } } });
      return;
    }
    if (msg.method === "initialized") {
      return;
    }
    if (msg.method === "thread/loaded/list") {
      send({ id: msg.id, result: { data: ["th-live"] } });
      return;
    }
    if (msg.method === "thread/list") {
      send({ id: msg.id, result: { data: [threadData] } });
      return;
    }
    if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "th-fork-replay", cwd: msg.params.cwd, createdAt: Date.now(), updatedAt: Date.now(), status: { type: "idle" }, turns: [] } } });
      return;
    }
    if (msg.method === "thread/resume") {
      threadData.turns[0].status = turnStatus;
      send({ id: msg.id, result: { thread: threadData } });
      return;
    }
    if (msg.method === "thread/read") {
      threadData.turns[0].status = turnStatus;
      send({ id: msg.id, result: { thread: threadData } });
      return;
    }
    if (msg.method === "test/drop_socket") {
      send({ id: msg.id, result: { pid: process.pid, connectionCount: currentConn } });
      setTimeout(() => {
        if (mode === "exit-on-drop") {
          ws.terminate();
          setTimeout(() => process.exit(1), 20);
        } else {
          if (msg.params?.completeTurn) turnStatus = "completed";
          ws.terminate();
        }
      }, 15);
      return;
    }
    if (msg.method === "test/ping") {
      send({ id: msg.id, result: { pid: process.pid, connectionCount: currentConn } });
      return;
    }
    send({ id: msg.id, result: {} });
  });
});

server.listen(socketPath);
`;
  writeFileSync(scriptPath, code, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe.skipIf(process.platform === "win32")("Codex X1: socket reconnect without killing live self-hosted app-server", () => {
  it("reconnects to the same live child PID when Unix WS closes transiently, without firing onDown", async () => {
    const script = makeFakeAppServerScript({ mode: "drop-once" });
    const dir = mkdtempSync(join(tmpdir(), "lsh-x1-sock-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "codex.sock");

    const lifecycle: string[] = [];
    const server = new CodexAppServer({
      command: script,
      socketPath,
      clientVersion: "test",
      reconnectBackoffsMs: [20, 40, 80, 160, 320],
      log: () => {},
      onNotification: () => {},
      onRequest: () => undefined,
      onDisconnected: () => lifecycle.push("disconnected"),
      onReconnected: () => lifecycle.push("reconnected"),
      onDown: (reason) => lifecycle.push(`down:${reason}`),
    });
    cleanups.push(() => server.stop());

    await server.start();
    const initialPid = server.pid!;
    expect(initialPid).toBeGreaterThan(0);

    // Drop the Unix WS while the child process remains alive.
    await server.request("test/drop_socket", {});
    await waitFor(() => lifecycle.includes("reconnected"));

    expect(lifecycle).toEqual(["disconnected", "reconnected"]);
    // Same PID stayed alive throughout — sibling TUI turns were NOT killed!
    const ping = await server.request<{ pid: number; connectionCount: number }>("test/ping", {});
    expect(ping.pid).toBe(initialPid);
    expect(ping.connectionCount).toBe(2);
  });

  it("aborts reconnect immediately and escalates to onDown once when child exits", async () => {
    const script = makeFakeAppServerScript({ mode: "exit-on-drop" });
    const dir = mkdtempSync(join(tmpdir(), "lsh-x1-exit-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "codex.sock");

    const downs: string[] = [];
    const server = new CodexAppServer({
      command: script,
      socketPath,
      clientVersion: "test",
      // Long backoffs verify that child exit aborts the sleep immediately instead of waiting!
      reconnectBackoffsMs: [10_000, 10_000, 10_000, 10_000, 10_000],
      log: () => {},
      onNotification: () => {},
      onRequest: () => undefined,
      onDown: (reason) => downs.push(reason),
    });
    cleanups.push(() => server.stop());

    await server.start();
    const startedAt = Date.now();
    await server.request("test/drop_socket", {});
    await waitFor(() => downs.length === 1);

    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(downs).toHaveLength(1);
    expect(downs[0]).toContain("exited");
  });

  it("escalates to onDown when reconnect exhausts all attempts", async () => {
    const script = makeFakeAppServerScript({ mode: "drop-forever" });
    const dir = mkdtempSync(join(tmpdir(), "lsh-x1-exhaust-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "codex.sock");

    const lifecycle: string[] = [];
    const server = new CodexAppServer({
      command: script,
      socketPath,
      clientVersion: "test",
      reconnectBackoffsMs: [15, 20, 25, 30, 35],
      log: () => {},
      onNotification: () => {},
      onRequest: () => undefined,
      onDisconnected: () => lifecycle.push("disconnected"),
      onReconnected: () => lifecycle.push("reconnected"),
      onDown: (reason) => lifecycle.push(`down:${reason}`),
    });
    cleanups.push(() => server.stop());

    await server.start();
    await server.request("test/drop_socket", {});
    await waitFor(() => lifecycle.some((entry) => entry.startsWith("down:")));

    expect(lifecycle[0]).toBe("disconnected");
    expect(lifecycle).not.toContain("reconnected");
    expect(lifecycle.filter((entry) => entry.startsWith("down:"))).toHaveLength(1);
    expect(lifecycle.at(-1)).toContain("reconnect failed after 5 attempts");
  });

  it("reconciles attached own threads on CodexDriver.onReconnected without marking active turns as error or detaching", async () => {
    const script = makeFakeAppServerScript({ mode: "drop-once" });
    const dir = mkdtempSync(join(tmpdir(), "lsh-x1-driver-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "codex.sock");

    const updates: { nativeId: string; update: SessionUpdate }[] = [];
    const detached: string[] = [];
    const host: DriverHost = {
      sessionSeen: () => {},
      update: (_agent, nativeId, update) => updates.push({ nativeId, update }),
      follow: async () => {},
      detached: (_agent, nativeId) => detached.push(nativeId),
      queue: () => {},
      removed: () => {},
      tasks: () => [],
      desktop: () => undefined,
      state: () => ({ get: () => undefined, set: () => {} }),
      log: () => {},
    };

    const driver = new CodexDriver({
      command: script,
      socketPath,
      hostVersion: "test",
      sharedSocketPath: false,
      desktopBusPath: false,
      reconnectBackoffsMs: [20, 40, 80, 160, 320],
    });
    cleanups.push(() => driver.stop());
    await driver.start(host);
    await driver.attach("th-live");

    const beforeServer = (driver as unknown as { server?: CodexAppServer }).server!;
    const beforePid = beforeServer.pid!;
    updates.length = 0;

    // Trigger WS drop AND let the turn complete while disconnected; on reconnect, driver reconciles via thread/resume + thread/read!
    await beforeServer.request("test/drop_socket", { completeTurn: true });
    await waitFor(() => updates.some((entry) => entry.update.sessionUpdate === "ls_turn" && entry.update.state === "ended"));

    expect(detached).toEqual([]);
    expect((driver as unknown as { server?: CodexAppServer }).server?.pid).toBe(beforePid);
    const turnEnd = updates.find((entry) => entry.update.sessionUpdate === "ls_turn" && entry.update.state === "ended");
    expect(turnEnd?.update).toMatchObject({ sessionUpdate: "ls_turn", state: "ended", turnId: "turn-1", stopReason: "end_turn" });
  });
});

describe("Codex X3: mid-turn fork version guard (< 0.143.0 falls back to Hub replay-fork)", () => {
  it("classifies Codex versions cleanly for native mid-turn fork support", () => {
    expect(supportsNativeMidTurnFork("0.142.0")).toBe(false);
    expect(supportsNativeMidTurnFork("0.142.9")).toBe(false);
    expect(supportsNativeMidTurnFork("0.114.0")).toBe(false);
    expect(supportsNativeMidTurnFork("0.143.0")).toBe(true);
    expect(supportsNativeMidTurnFork("0.143.0-alpha.1")).toBe(true);
    expect(supportsNativeMidTurnFork("0.163.0")).toBe(true);
    expect(supportsNativeMidTurnFork("1.0.0")).toBe(true);
    // Dev / synthetic fake versions keep native path working.
    expect(supportsNativeMidTurnFork("0.0.0-fake")).toBe(true);
    expect(supportsNativeMidTurnFork(undefined)).toBe(true);
  });

  it("bypasses native thread/fork with not_supported for upTo on < 0.143.0, while allowing whole-session fork and >= 0.143.0", async () => {
    const rpcCalls: { method: string; params: unknown }[] = [];
    const driver = new CodexDriver({
      socketPath: join(tmpdir(), "unused-x3.sock"),
      hostVersion: "test",
      sharedSocketPath: false,
      desktopBusPath: false,
    });
    const internal = driver as unknown as {
      current: { installed: boolean; version?: string };
      readThread: () => Promise<Record<string, unknown>>;
      rpc: (method: string, params: unknown) => Promise<unknown>;
    };
    internal.readThread = async () => ({
      id: "th-1",
      cwd: "/repo",
      turns: [{ id: "turn-1", items: [{ id: "item-1" }] }, { id: "turn-2", items: [{ id: "item-2" }] }],
    });
    internal.rpc = async (method, params) => {
      rpcCalls.push({ method, params });
      return { thread: { id: "th-forked", cwd: "/repo", createdAt: 1, updatedAt: 2 } };
    };

    // Codex 0.142.0 + upTo -> rejects with not_supported without calling thread/fork!
    internal.current = { installed: true, version: "0.142.0" };
    let caught: unknown;
    try {
      await driver.fork("th-1", { cwd: "/repo", sourceCwd: "/repo", upTo: { itemId: "item-1", turn: 1 } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RpcError);
    expect((caught as RpcError).appCode).toBe("not_supported");
    expect(rpcCalls).toHaveLength(0);

    // Codex 0.142.0 without upTo (whole conversation) -> still uses native thread/fork.
    await driver.fork("th-1", { cwd: "/repo", sourceCwd: "/repo" });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]?.method).toBe("thread/fork");

    // Codex 0.143.0 + upTo -> uses native thread/fork with lastTurnId.
    internal.current = { installed: true, version: "0.143.0" };
    await driver.fork("th-1", { cwd: "/repo", sourceCwd: "/repo", upTo: { itemId: "item-1", turn: 1 } });
    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls[1]?.params).toMatchObject({ threadId: "th-1", lastTurnId: "turn-1" });
  });

  it.skipIf(process.platform === "win32")("causes SessionHub.fork to fall back to replay-fork with honest notice on Codex 0.142.0", async () => {
    const script = makeFakeAppServerScript({ mode: "version-fork", version: "0.142.0" });
    const home = mkdtempSync(join(tmpdir(), "lsh-x3-hub-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const host: RunningHost = await startHost({
      home,
      version: "test",
      iceServers: false,
      discoveryIntervalMs: 0,
      log: () => {},
      drivers: () => [
        new CodexDriver({
          command: script,
          socketPath: join(home, "codex.sock"),
          hostVersion: "test",
          sharedSocketPath: false,
          desktopBusPath: false,
        }),
      ],
    });
    cleanups.push(() => host.stop());

    const client = await connectHost(host.paths.hostSocket);
    cleanups.push(() => client.close());
    const events: SessionEvent[] = [];
    client.on("session.event", (event) => events.push(event));

    // Ensure the thread is discovered before subscribing (avoids racing async reattachLoaded under load).
    await client.call("sessions.list", {});
    await client.call("sessions.subscribe", { sessionId: "codex:th-live", fromSeq: 0 });
    await waitFor(() =>
      events.some((event) => event.sessionId === "codex:th-live" && event.update.sessionUpdate === "agent_message_chunk"),
    );
    const firstMsg = events.find((event) => event.sessionId === "codex:th-live" && event.update.sessionUpdate === "agent_message_chunk");
    expect(firstMsg).toBeDefined();
    const itemId = firstMsg!.update.sessionUpdate === "agent_message_chunk" ? firstMsg!.update.messageId : "";

    const { session: forked } = await client.call("sessions.fork", { sessionId: "codex:th-live", itemId });
    expect(forked.nativeId).toBe("th-fork-replay");
    await client.call("sessions.subscribe", { sessionId: forked.id, fromSeq: 0 });
    await waitFor(() =>
      events.some((event) => event.sessionId === forked.id && event.update.sessionUpdate === "ls_notice" && event.update.title === "分叉的会话"),
    );
    const forkNotice = events.find(
      (event) => event.sessionId === forked.id && event.update.sessionUpdate === "ls_notice" && event.update.title === "分叉的会话",
    );
    expect(forkNotice).toBeDefined();
  }, 20_000);
});
