import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acpAgentSettingsSchema, RpcError, type AcpAgentSettings, type SessionUpdate } from "@linkshell/wire";
import { AcpConnection, AcpProtocolError } from "../src/drivers/acp/connection.js";
import { AcpDriver } from "../src/drivers/acp/driver.js";
import type { DriverHost } from "../src/drivers/types.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeScript(name: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lsh-acp-${name}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, body, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeHost(initialSettings?: Partial<AcpAgentSettings>) {
  let settings = acpAgentSettingsSchema.parse(initialSettings ?? {});
  const updates: { agent: string; nativeId: string; update: SessionUpdate }[] = [];
  const stateMap = new Map<string, Map<string, string>>();
  const agentMap = new Map<string, Map<string, string>>();
  const storeFor = (root: Map<string, Map<string, string>>, key: string) => {
    let bucket = root.get(key);
    if (!bucket) root.set(key, (bucket = new Map()));
    return {
      get: (k: string) => bucket!.get(k),
      set: (k: string, v: string) => {
        bucket!.set(k, v);
      },
    };
  };
  const host: DriverHost = {
    agentSettings: () => settings,
    sessionSeen: () => {},
    update: (agent, nativeId, update) => updates.push({ agent, nativeId, update }),
    follow: async () => {},
    detached: () => {},
    queue: () => {},
    removed: () => {},
    tasks: () => [],
    desktop: () => undefined,
    state: (agent, nativeId) => storeFor(stateMap, `${agent}:${nativeId}`),
    agentState: (agent) => storeFor(agentMap, agent),
    log: () => {},
  };
  return {
    host,
    updates,
    setSettings(next: Partial<AcpAgentSettings>) {
      settings = acpAgentSettingsSchema.parse(next);
    },
  };
}

describe("ACP A1: effectiveProtocolVersion, hybridV1, and native v2 client-service boundary", () => {
  const agentScript = (mode: "v1" | "v2" | "hybrid-v1") =>
    makeScript(
      `a1-${mode}`,
      `
import { createInterface } from "node:readline";
const mode = ${JSON.stringify(mode)};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const pending = new Map();
let seq = 0;
const ask = (method, params) => new Promise((resolve) => {
  const id = "srv-" + (++seq);
  pending.set(id, resolve);
  send({ id, method, params });
});
createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined && msg.id !== undefined) {
    const done = pending.get(msg.id);
    if (done) {
      pending.delete(msg.id);
      done(msg);
    }
    return;
  }
  if (msg.method === "initialize") {
    if (mode === "v2") {
      send({ id: msg.id, result: { protocolVersion: 2, info: { name: "native-v2" }, capabilities: { session: {} } } });
    } else if (mode === "hybrid-v1") {
      send({ id: msg.id, result: { protocolVersion: 2, agentInfo: { name: "hybrid-v1" }, agentCapabilities: { loadSession: true } } });
    } else {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "native-v1" }, agentCapabilities: { loadSession: true } } });
    }
    return;
  }
  if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "s-1" } });
    return;
  }
  if (msg.method === "test/call_services") {
    const fsResp = await ask("fs/read_text_file", { sessionId: "s-1", path: msg.params.path });
    const termResp = await ask("terminal/create", { sessionId: "s-1", command: process.execPath, args: ["-e", "process.stdout.write('ok')"] });
    send({ id: msg.id, result: { fsResp, termResp } });
    return;
  }
  send({ id: msg.id, result: {} });
});
`,
    );

  it("rejects inbound fs/* and terminal/* with -32601 on true native ACP v2 connections", async () => {
    const script = agentScript("v2");
    const workDir = mkdtempSync(join(tmpdir(), "lsh-a1-v2-"));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));
    const filePath = join(workDir, "sample.txt");
    writeFileSync(filePath, "hello");

    const { host } = makeHost({ protocolVersion: 2 });
    const driver = new AcpDriver(
      { id: "v2-test", label: "V2", tier: "remote", command: process.execPath, args: [script], transport: "stdio" },
      { hostVersion: "test" },
    );
    cleanups.push(() => driver.stop());
    await driver.start(host);
    await driver.createSession({ cwd: workDir });

    const conn = (driver as unknown as { connection?: AcpConnection }).connection!;
    expect(conn.effectiveProtocolVersion).toBe(2);
    expect(conn.isHybridV1).toBe(false);
    expect(conn.advertisedClientServices).toEqual({ fs: false, terminal: false });

    const result = await conn.request<{ fsResp: { error?: { code: number } }; termResp: { error?: { code: number } } }>(
      "test/call_services",
      { path: filePath },
    );
    expect(result.fsResp.error?.code).toBe(-32601);
    expect(result.termResp.error?.code).toBe(-32601);
  });

  it("identifies hybrid v1 (e.g. Antigravity) as effectiveProtocolVersion=1 with client services enabled", async () => {
    const script = agentScript("hybrid-v1");
    const workDir = mkdtempSync(join(tmpdir(), "lsh-a1-hybrid-"));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));
    const filePath = join(workDir, "sample.txt");
    writeFileSync(filePath, "hybrid-content");

    const { host } = makeHost({ protocolVersion: 2 });
    const driver = new AcpDriver(
      { id: "hybrid-test", label: "Hybrid", tier: "remote", command: process.execPath, args: [script], transport: "stdio" },
      { hostVersion: "test" },
    );
    cleanups.push(() => driver.stop());
    await driver.start(host);
    await driver.createSession({ cwd: workDir });

    const conn = (driver as unknown as { connection?: AcpConnection }).connection!;
    expect(conn.effectiveProtocolVersion).toBe(1);
    expect(conn.isHybridV1).toBe(true);
    expect(conn.advertisedClientServices).toEqual({ fs: true, terminal: true });

    const result = await conn.request<{ fsResp: { result?: { content?: string }; error?: unknown }; termResp: { result?: { terminalId?: string }; error?: unknown } }>(
      "test/call_services",
      { path: filePath },
    );
    expect(result.fsResp.error).toBeUndefined();
    expect(result.fsResp.result?.content).toBe("hybrid-content");
    expect(result.termResp.error).toBeUndefined();
    expect(typeof result.termResp.result?.terminalId).toBe("string");
  });
});

describe("ACP A2: cancelSubagent invalidates target subtree approvals/questions before session/cancel while preserving parent & sibling approvals", () => {
  it("cancels child and grandchild approvals/questions in order without touching parent or sibling", async () => {
    const { host, updates } = makeHost({ protocolVersion: 1, experimental: true });
    const driver = new AcpDriver(
      { id: "sub-test", label: "Sub", tier: "remote", command: process.execPath, args: [], transport: "stdio" },
      { hostVersion: "test" },
    );
    const events: string[] = [];
    const internal = driver as unknown as {
      host: DriverHost;
      connection: { notify: (method: string, params: unknown) => void; protocolVersion: 1; alive: boolean };
      stateFor: (id: string, cwd: string) => { loaded: boolean };
      onUpdate: (sessionId: string, raw: unknown) => void;
      onRequest: (method: string, params: unknown, id: string) => Promise<unknown>;
    };
    internal.host = host;
    internal.connection = {
      protocolVersion: 1,
      alive: true,
      notify: (method, params) => {
        events.push(`notify:${method}:${(params as { sessionId?: string }).sessionId}`);
      },
    };

    const root = internal.stateFor("root", "/repo");
    root.loaded = true;
    internal.onUpdate("root", { sessionUpdate: "subagent_update", sessionId: "child-1", title: "C1", capabilities: { cancel: {} }, state: { state: "running" } });
    internal.onUpdate("root", { sessionUpdate: "subagent_update", sessionId: "child-2", title: "C2", capabilities: { cancel: {} }, state: { state: "running" } });
    internal.onUpdate("child-1", { sessionUpdate: "subagent_update", sessionId: "grandchild-1", title: "G1", capabilities: { cancel: {} }, state: { state: "running" } });

    const reqPerm = (sessionId: string, rpcId: string) =>
      internal.onRequest(
        "session/request_permission",
        {
          sessionId,
          toolCall: { toolCallId: `tool-${rpcId}`, title: `Action ${rpcId}` },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        rpcId,
      );

    const parentPerm = reqPerm("root", "p-root");
    const child1Perm = reqPerm("child-1", "p-c1");
    const grandchildPerm = reqPerm("grandchild-1", "p-g1");
    const siblingPerm = reqPerm("child-2", "p-c2");
    const grandchildQuestion = internal.onRequest(
      "elicitation/create",
      {
        mode: "form",
        sessionId: "grandchild-1",
        message: "Confirm",
        requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
      "q-g1",
    );

    void child1Perm.then((res) => events.push(`resolved:c1:${JSON.stringify(res)}`));
    void grandchildPerm.then((res) => events.push(`resolved:g1:${JSON.stringify(res)}`));
    void grandchildQuestion.then((res) => events.push(`resolved:qg1:${JSON.stringify(res)}`));

    const findReqId = (toolTitle: string) => {
      const found = updates.find(
        (entry) => entry.update.sessionUpdate === "ls_permission" && entry.update.title.includes(toolTitle),
      );
      return found?.update.sessionUpdate === "ls_permission" ? found.update.requestId : undefined;
    };
    const rootReqId = findReqId("Action p-root")!;
    const child1ReqId = findReqId("Action p-c1")!;
    const grandchildReqId = findReqId("Action p-g1")!;
    const siblingReqId = findReqId("Action p-c2")!;
    expect(rootReqId && child1ReqId && grandchildReqId && siblingReqId).toBeTruthy();

    // Track exact ordering between ls_permission_resolved and session/cancel.
    const origUpdate = host.update;
    host.update = (agent, nativeId, update, itemId, ts) => {
      if (update.sessionUpdate === "ls_permission_resolved") {
        events.push(`emit_resolved:${update.requestId}:${update.reason ?? ""}`);
      }
      origUpdate(agent, nativeId, update, itemId, ts);
    };

    await driver.cancelSubagent("root", "child-1");

    // Both child-1 and grandchild-1 permissions + question resolve as cancelled.
    expect(await child1Perm).toEqual({ outcome: { outcome: "cancelled" } });
    expect(await grandchildPerm).toEqual({ outcome: { outcome: "cancelled" } });
    expect(await grandchildQuestion).toEqual({ action: "cancel" });

    // Every invalidation happened BEFORE session/cancel was sent.
    const cancelIdx = events.indexOf("notify:session/cancel:child-1");
    expect(cancelIdx).toBeGreaterThan(-1);
    expect(events.indexOf(`emit_resolved:${child1ReqId}:cancelled`)).toBeGreaterThan(-1);
    expect(events.indexOf(`emit_resolved:${child1ReqId}:cancelled`)).toBeLessThan(cancelIdx);
    expect(events.indexOf(`emit_resolved:${grandchildReqId}:cancelled`)).toBeGreaterThan(-1);
    expect(events.indexOf(`emit_resolved:${grandchildReqId}:cancelled`)).toBeLessThan(cancelIdx);

    // Cancelled approvals can no longer be answered.
    await expect(driver.respondPermission("root", child1ReqId, "allow")).rejects.toMatchObject({ appCode: "not_found" });
    await expect(driver.respondPermission("root", grandchildReqId, "allow")).rejects.toMatchObject({ appCode: "not_found" });

    // Parent and sibling approvals remain completely intact and answerable!
    await driver.respondPermission("root", rootReqId, "allow");
    await driver.respondPermission("root", siblingReqId, "allow");
    expect(await parentPerm).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(await siblingPerm).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  });
});

describe("ACP A3: JSON-RPC -32022 version incompatibility halts auto-restart until config changes", () => {
  it("catches -32022, throws AcpProtocolError, maps to protocol_incompatible, and halts restarts without auto-upgrading v1 -> v2", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "lsh-a3-"));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));
    const spawnLog = join(workDir, "spawns.log");

    // Agent requires protocolVersion === 2 and responds with standard ACP -32022 on v1.
    const script = makeScript(
      "v2-only-agent",
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (msg.params?.protocolVersion !== 2) {
      send({
        id: msg.id,
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: { supportedVersions: [2] },
        },
      });
      return;
    }
    send({ id: msg.id, result: { protocolVersion: 2, info: { name: "v2-only" }, capabilities: { session: {} } } });
    return;
  }
  send({ id: msg.id, result: {} });
});
`,
    );

    // 1. Direct AcpConnection.start() check: throws AcpProtocolError with requestedVersion + agentVersions.
    let exitCount = 0;
    const direct = new AcpConnection({
      command: process.execPath,
      args: [script],
      protocolVersion: 1,
      clientVersion: "test",
      onUpdate: () => {},
      onRequest: () => ({}),
      onExit: () => {
        exitCount += 1;
      },
    });
    let caught: unknown;
    try {
      await direct.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AcpProtocolError);
    expect((caught as AcpProtocolError).requestedVersion).toBe(1);
    expect((caught as AcpProtocolError).agentVersions).toEqual([2]);
    expect(direct.alive).toBe(false);
    // Transport was stopped cleanly, so onExit must not fire spurious crash recovery.
    expect(exitCount).toBe(0);

    // 2. AcpDriver integration: halts scheduleRestart() loop and maps calls to protocol_incompatible.
    writeFileSync(spawnLog, "");
    const { host, setSettings } = makeHost({ protocolVersion: 1 });
    const driver = new AcpDriver(
      { id: "v2-only", label: "V2Only", tier: "remote", command: process.execPath, args: [script], transport: "stdio", discover: true },
      { hostVersion: "test" },
    );
    cleanups.push(() => driver.stop());
    await driver.start(host);

    expect(driver.status().problem).toContain("不兼容的 ACP 协议版本");
    expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);

    // Subsequent calls fail with protocol_incompatible and do NOT respawn or auto-upgrade.
    let rpcErr: unknown;
    try {
      await driver.acpInfo();
    } catch (error) {
      rpcErr = error;
    }
    expect(rpcErr).toBeInstanceOf(RpcError);
    expect((rpcErr as RpcError).appCode).toBe("protocol_incompatible");
    expect((rpcErr as RpcError).data).toMatchObject({ code: "protocol_incompatible", requestedVersion: 1, agentVersions: [2] });

    // Wait past initial restartDelay (1s) to verify no background restart timer fires!
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);

    // Once user explicitly updates config to protocolVersion: 2 via configureAcp, handshake succeeds!
    const nextSettings = acpAgentSettingsSchema.parse({ protocolVersion: 2 });
    setSettings(nextSettings);
    await driver.configureAcp(nextSettings);
    const info = await driver.acpInfo();
    expect(info.features.protocolVersion).toBe(2);
    expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(2);
  }, 15_000);

  it("settles cancel immediately when ACP connection is down and drains queued prompts when turn is already idle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-acp-queue-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { host, updates } = makeHost();
    const driver = new AcpDriver(
      {
        id: "acp-queue-test",
        label: "AcpQueueTest",
        command: process.execPath,
        args: ["-e", "process.stdin.resume()"],
      },
      { hostVersion: "test" },
    );
    (driver as unknown as { host: DriverHost }).host = host;

    // 1. Dead connection during active turn: cancel settles immediately instead of waiting for recovery timer.
    const state1 = (driver as unknown as { stateFor(id: string, cwd: string): {
      loaded: boolean;
      turnActive: boolean;
      inflight: number;
      queue: { content: { type: "text"; text: string }[]; clientMessageId: string }[];
    } }).stateFor("s-dead", dir);
    state1.loaded = true;
    state1.turnActive = true;
    state1.inflight = 1;
    await driver.cancel("s-dead");
    expect(state1.turnActive).toBe(false);
    expect(updates.some((entry) => entry.nativeId === "s-dead" && entry.update.sessionUpdate === "ls_turn" && entry.update.state === "ended" && entry.update.stopReason === "cancelled")).toBe(true);

    // 2. Idle session with lingering queued prompt: sendQueuedNow dispatches the chosen item immediately.
    const state2 = (driver as unknown as { stateFor(id: string, cwd: string): {
      loaded: boolean;
      turnActive: boolean;
      queue: { content: { type: "text"; text: string }[]; clientMessageId: string }[];
    } }).stateFor("s-idle-q", dir);
    state2.loaded = true;
    state2.turnActive = false;
    state2.queue.push(
      { content: [{ type: "text", text: "first" }], clientMessageId: "q-1" },
      { content: [{ type: "text", text: "second" }], clientMessageId: "q-2" },
    );
    const started: string[] = [];
    (driver as unknown as { startTurn(nativeId: string, state: unknown, content: unknown, id: string): void }).startTurn = (
      _nativeId,
      _state,
      _content,
      id,
    ) => {
      started.push(id);
    };
    await driver.sendQueuedNow("s-idle-q", "q-2");
    expect(started).toEqual(["q-2"]);
    expect(state2.queue.map((entry) => entry.clientMessageId)).toEqual(["q-1"]);
  });
});
