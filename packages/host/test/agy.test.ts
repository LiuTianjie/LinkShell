import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGY_SKIP_PERMISSIONS_FLAG,
  AGY_TURBO_MODE,
  AgyDriver,
  agySpec,
  parseAgyModelsOutput,
  pickAgyTurboAllowOption,
} from "../src/drivers/acp/agy.js";
import {
  AntigravityDriver,
  TranscriptTail,
  antigravityContextWindow,
  desktopModeFromPolicy,
  parseAntigravityTranscript,
  policyFromDesktopMode,
} from "../src/drivers/acp/antigravity.js";
import { normalizeAcpUpdate } from "../src/drivers/acp/mapper.js";
import { antigravityInteraction } from "../src/drivers/acp/antigravity-questions.js";
import { ACP_AGENTS, defaultDrivers } from "../src/drivers/registry.js";
import type { DriverHost } from "../src/drivers/types.js";

const tempDirs: string[] = [];
const drivers: AgyDriver[] = [];

afterEach(async () => {
  while (drivers.length) {
    await drivers.pop()!.stop();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeAgyBinary(
  dir: string,
  options: {
    failModels?: boolean;
    customModels?: { value: string; name: string }[];
    listedSessions?: { sessionId: string; cwd: string; title: string }[];
    cancelRejects?: boolean;
    rejectTurboFlag?: boolean;
    requestPermissionOnPrompt?: boolean;
    includeAutoMode?: boolean;
  } = {},
): string {
  const binPath = join(dir, "agy");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const args = process.argv.slice(2);
const arg = args[0];
const hasSkipPermissions = args.includes("--dangerously-skip-permissions");
if (arg === "--version") {
  console.log("1.5.14");
  process.exit(0);
}
if (arg === "models") {
  if (${JSON.stringify(Boolean(options.failModels))}) {
    console.error("custom provider does not support models subcommand");
    process.exit(1);
  }
  process.stdout.write("\\r⠋ Fetching available models...\\r");
  console.log("gemini-4-neon-high             Gemini 4 Neon (High)");
  console.log("gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)");
  console.log("gemini-4-neon-medium           Gemini 4 Neon (Medium)");
  console.log("gemini-4-neon-low              Gemini 4 Neon (Low)");
  console.log("gemini-3.8-flash-high          Gemini 3.8 Flash (High)");
  console.log("gemini-3.8-flash-low           Gemini 3.8 Flash (Low)");
  console.log("gemini-pro-orchestrator-neon   Orchestrator (Neon)");
  process.exit(0);
}
if (args.includes("--output-format") && args.some((a) => a.startsWith("-p="))) {
  const convIdx = args.indexOf("--conversation");
  const convId = convIdx >= 0 ? args[convIdx + 1] : "side-conv-11111111-2222-3333-4444-555555555555";
  const promptArg = args.find((a) => a.startsWith("-p=")) || "";
  const promptText = promptArg.slice(3);
  const home = process.env.HOME || "";
  if (home) {
    const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, convId + ".db"), "ephemeral");
  }
  console.log(JSON.stringify({ event: "init", conversation_id: convId }));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, tool_summary: "Reading context" } }));
  const reply = convIdx >= 0 ? "FOLLOWUP:" + promptText : "SIDE_OK:" + (promptText.includes("MAIN_CTX_TOKEN") ? "HAS_CTX" : "NO_CTX");
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_type: "agent_response", text_delta: reply } }));
  console.log(JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: reply } }));
  process.exit(0);
}
if (arg !== "acp") {
  process.exit(2);
}
if (hasSkipPermissions && ${JSON.stringify(Boolean(options.rejectTurboFlag))}) {
  console.error("flag provided but not defined: -dangerously-skip-permissions");
  process.exit(2);
}

const customModels = ${JSON.stringify(options.customModels ?? null)};
const listedSessions = ${JSON.stringify(options.listedSessions ?? [])};
const cancelRejects = ${JSON.stringify(Boolean(options.cancelRejects))};
const requestPermissionOnPrompt = ${JSON.stringify(Boolean(options.requestPermissionOnPrompt))};
const includeAutoMode = ${JSON.stringify(Boolean(options.includeAutoMode))};
let currentModel = customModels ? customModels[0].value : "gemini-4-neon";
let currentThought = "high";
let currentMode = "default";
let sessionCounter = 0;
let inflightPromptId = null;
let pendingPermissionWaiter = null;

function configOptions() {
  const opts = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: customModels || [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    },
  ];
  if (!customModels && currentModel !== "gemini-pro-orchestrator-neon") {
    opts.push({
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: currentThought,
      options: currentModel === "gemini-4-neon"
        ? [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ]
        : [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
    });
  }
  const modeValues = [
    { value: "default", name: "Default" },
    { value: "accept-edits", name: "Accept edits" },
    ...(includeAutoMode ? [{ value: "auto", name: "Auto" }] : []),
    { value: "plan", name: "Plan" },
  ];
  opts.push({
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: currentMode,
    options: modeValues,
  });
  return opts;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pendingPermissionWaiter && msg.id === pendingPermissionWaiter.id) {
    const waiter = pendingPermissionWaiter;
    pendingPermissionWaiter = null;
    waiter.resolve(msg.result);
    return;
  }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") {
    reply({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { list: {}, load: {}, resume: {}, close: {} },
      },
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
    });
  } else if (msg.method === "session/list") {
    reply({ sessions: listedSessions });
  } else if (msg.method === "session/new") {
    const id = sessionCounter === 0 ? "cli-session-new" : "cli-session-" + sessionCounter;
    sessionCounter += 1;
    reply({ sessionId: id, configOptions: configOptions() });
  } else if (msg.method === "session/resume" || msg.method === "session/load") {
    reply({ sessionId: msg.params.sessionId, configOptions: configOptions() });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") currentModel = msg.params.value;
    if (msg.params.configId === "thought_level") currentThought = msg.params.value;
    if (msg.params.configId === "mode") currentMode = msg.params.value;
    reply({ configOptions: configOptions() });
  } else if (msg.method === "session/cancel") {
    if (inflightPromptId !== null) {
      const id = inflightPromptId;
      inflightPromptId = null;
      if (cancelRejects) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32800, message: "Request cancelled" } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }) + "\\n");
      }
    }
  } else if (msg.method === "session/prompt") {
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
    if (text.includes("HOLD_OPEN")) {
      inflightPromptId = msg.id;
      return;
    }
    const finishPrompt = (permResult) => {
      const permTag = permResult ? \` perm=\${permResult.outcome && permResult.outcome.optionId}\` : "";
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: \`model=\${currentModel} thought=\${currentThought} mode=\${currentMode} skip=\${hasSkipPermissions}\${permTag} text=\${text}\`,
            },
          },
        },
      }) + "\\n");
      reply({ stopReason: "end_turn" });
    };
    if (requestPermissionOnPrompt || text.includes("ASK_PERM")) {
      const reqId = "perm-" + String(msg.id);
      pendingPermissionWaiter = { id: reqId, resolve: finishPrompt };
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: "tc-perm", title: "Run command", kind: "execute" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      }) + "\\n");
      return;
    }
    finishPrompt(null);
  } else {
    reply({});
  }
});
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

/** `agy`'s conversation_summaries.db with the columns agy 1.5.31 has that the driver reads. */
function writeCliSummaries(
  cliDir: string,
  rows: { id: string; appDataDir?: string | null; source?: string | null; parent?: string | null; depth?: number | null; agentName?: string | null; killed?: number | null }[],
): void {
  mkdirSync(cliDir, { recursive: true });
  const db = new DatabaseSync(join(cliDir, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      source TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      killed NUMERIC,
      app_data_dir TEXT
    );
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;
  `);
  const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(row.id, row.source ?? "", row.agentName ?? "", row.parent ?? "", row.depth ?? 0, row.killed ?? 0, row.appDataDir ?? "");
  }
  db.close();
}

function makeMockHost(): {
  host: DriverHost;
  updates: { nativeId: string; update: unknown }[];
  agentStore: Map<string, string>;
  waitForTurnEnd: (nativeId: string) => Promise<void>;
} {
  const updates: { nativeId: string; update: unknown }[] = [];
  const sessionStore = new Map<string, Map<string, string>>();
  const agentStore = new Map<string, string>();
  const waiters: { nativeId: string; resolve: () => void }[] = [];
  const host: DriverHost = {
    sessionSeen: () => {},
    update: (_agent, nativeId, update) => {
      updates.push({ nativeId, update });
      if ((update as { sessionUpdate?: string; state?: string }).sessionUpdate === "ls_turn" && (update as { state?: string }).state === "ended") {
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.nativeId === nativeId) {
            waiters.splice(i, 1)[0]!.resolve();
          }
        }
      }
    },
    follow: async () => {},
    detached: () => {},
    queue: () => {},
    removed: () => {},
    tasks: () => [],
    desktop: () => undefined,
    state: (_agent, nativeId) => ({
      get: (key) => sessionStore.get(nativeId)?.get(key),
      set: (key, value) => {
        if (!sessionStore.has(nativeId)) sessionStore.set(nativeId, new Map());
        sessionStore.get(nativeId)!.set(key, value);
      },
    }),
    agentState: () => ({
      get: (key) => agentStore.get(key),
      set: (key, value) => agentStore.set(key, value),
    }),
    log: () => {},
  };
  const waitForTurnEnd = (nativeId: string) =>
    new Promise<void>((resolve, reject) => {
      if (updates.some((u) => u.nativeId === nativeId && (u.update as { sessionUpdate?: string; state?: string }).sessionUpdate === "ls_turn" && (u.update as { state?: string }).state === "ended")) {
        resolve();
        return;
      }
      const timer = setTimeout(() => reject(new Error("timed out waiting for turn end")), 5000);
      waiters.push({
        nativeId,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  return { host, updates, agentStore, waitForTurnEnd };
}

describe("parseAgyModelsOutput", () => {
  it("groups multi-effort models like agy acp configOptions and preserves single-entry models", () => {
    const raw = [
      "\r\x1b[2K⠋ Fetching available models...\r",
      "gemini-4-neon-high             Gemini 4 Neon (High)",
      "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
      "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
      "gemini-4-neon-low              Gemini 4 Neon (Low)",
      "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
      "gemini-3.8-flash-high          Gemini 3.8 Flash (High)",
      "gemini-3.8-flash-medium        Gemini 3.8 Flash (Medium)",
      "gemini-3.8-flash-low           Gemini 3.8 Flash (Low)",
      "gpt-oss-120b-medium            GPT-OSS 120B (Medium)",
    ].join("\n");

    const catalog = parseAgyModelsOutput(raw);
    expect(catalog.models).toEqual([
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ]);
    expect(catalog.defaultModel).toBe("gemini-4-neon");
    expect(catalog.effortsByModel.get("gemini-4-neon")).toEqual({
      defaultEffort: "high",
      values: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    });
    expect(catalog.effortsByModel.get("gemini-3.8-flash")?.values.map((v) => v.value)).toEqual(["low", "medium", "high"]);
    expect(catalog.effortsByModel.has("gemini-pro-orchestrator-neon")).toBe(false);
    expect(catalog.effortsByModel.has("gpt-oss-120b-medium")).toBe(false);

    // Non-TTY `agy models` separates model ID and display name with a single tab.
    const tsv = parseAgyModelsOutput(
      "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n",
    );
    expect(tsv.models).toEqual([
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ]);
    expect(tsv.effortsByModel.get("gemini-4-neon")?.values.map((v) => v.value)).toEqual(["low", "high"]);
  });
});

describe("AgyDriver registration & protocol parity", () => {
  it("retries a rejected Desktop send on its own published hub without confirming or interrupting it first", async () => {
    const home = makeTempDir("ls-desktop-hub-");
    const data = join(home, ".gemini", "antigravity");
    const logDir = process.platform === "darwin" ? join(home, "Library", "Logs", "Antigravity") : join(home, ".config", "Antigravity", "logs");
    mkdirSync(logDir, { recursive: true });
    mkdirSync(join(data, "brain", "existing"), { recursive: true });
    mkdirSync(join(data, "daemon"));
    writeFileSync(join(logDir, "language_server.log"), "Language server listening on random port at 55201 for HTTP\n");
    for (const port of [55201, 55202]) {
      writeFileSync(join(data, "daemon", `hub_${port}.json`), JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: `fixture-${port}` }), { mode: 0o600 });
    }
    writeFileSync(join(data, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_TEST\n");
    const driver = new AntigravityDriver({ hostVersion: "test", env: { PATH: "", HOME: home, LINKSHELL_HOME: home, ANTIGRAVITY_APP_DATA_DIR: data } });
    const { host, updates } = makeMockHost();
    let attempts = 0;
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new URL(String(url)).port).toBe("55201");
      expect(new Headers(init?.headers).get("x-codeium-csrf-token")).toBe("fixture-55201");
      if (String(url).endsWith("/SendUserCascadeMessage") && ++attempts === 1) return Response.json({ message: "busy" }, { status: 409 });
      return Response.json({});
    });
    try {
      await driver.start(host);
      const send = () => driver.prompt("existing", [{ type: "text", text: "follow up" }], "same-id");
      const echoes = () => updates.filter(({ update }) => (update as { sessionUpdate: string }).sessionUpdate === "user_message_chunk");
      await expect(send()).rejects.toThrow("busy");
      expect(echoes()).toHaveLength(0);
      await expect(send()).resolves.toBe("started");
      expect(echoes()).toHaveLength(1);
      expect(request.mock.calls.some(([url]) => String(url).endsWith("/CancelCascadeInvocation"))).toBe(false);
    } finally {
      await driver.stop();
      request.mockRestore();
    }
  });

  it("discovers a running Desktop hub from daemon/hub_*.json and reports lsVersion even when language_server.log is missing (Windows layout)", async () => {
    const home = makeTempDir("ls-desktop-win-hub-");
    const data = join(home, ".gemini", "antigravity");
    mkdirSync(join(data, "brain", "existing"), { recursive: true });
    mkdirSync(join(data, "daemon"), { recursive: true });
    // Deliberately omit language_server.log (simulates Windows or custom log path).
    writeFileSync(
      join(data, "daemon", "hub_55301.json"),
      JSON.stringify({ pid: process.pid, httpPort: 55301, csrfToken: "win-token-55301", lsVersion: "2.35.1" }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(data, "daemon", "hub_55302.json"),
      JSON.stringify({ pid: 99999999, httpPort: 55302, csrfToken: "dead-token" }),
      { mode: 0o600 },
    );
    writeFileSync(join(data, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_TEST\n");
    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: home, LINKSHELL_HOME: home, ANTIGRAVITY_APP_DATA_DIR: data },
    });
    const { host } = makeMockHost();
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new URL(String(url)).port).toBe("55301");
      expect(new Headers(init?.headers).get("x-codeium-csrf-token")).toBe("win-token-55301");
      if (String(url).endsWith("/StartCascade")) return Response.json({ cascadeId: "new-win-session" });
      return Response.json({});
    });
    try {
      const started = await driver.start(host);
      expect(started).toEqual({ installed: true, version: "2.35.1" });
      const created = await driver.createSession({ cwd: home });
      expect(created.nativeId).toBe("new-win-session");
    } finally {
      await driver.stop();
      request.mockRestore();
    }
  });

  it("treats EPERM from process.kill(pid, 0) as alive and falls back past stale language_server.log ports", async () => {
    const home = makeTempDir("ls-desktop-eperm-hub-");
    const data = join(home, ".gemini", "antigravity");
    const logDir = process.platform === "darwin" ? join(home, "Library", "Logs", "Antigravity") : join(home, ".config", "Antigravity", "logs");
    mkdirSync(logDir, { recursive: true });
    mkdirSync(join(data, "brain", "existing"), { recursive: true });
    mkdirSync(join(data, "daemon"), { recursive: true });
    // Stale log announces an old dead port while the real running hub is an elevated process (kill -> EPERM).
    writeFileSync(join(logDir, "language_server.log"), "Language server listening on random port at 55401 for HTTP\n");
    writeFileSync(
      join(data, "daemon", "hub_55401.json"),
      JSON.stringify({ pid: 99999998, httpPort: 55401, csrfToken: "stale-token" }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(data, "daemon", "hub_55402.json"),
      JSON.stringify({ pid: 424242, httpPort: 55402, csrfToken: "elevated-token", lsVersion: "2.35.1" }),
      { mode: 0o600 },
    );
    writeFileSync(join(data, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_TEST\n");
    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: home, LINKSHELL_HOME: home, ANTIGRAVITY_APP_DATA_DIR: data },
    });
    const { host } = makeMockHost();
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: number | NodeJS.Signals) => {
      if (pid === 424242 && signal === 0) {
        const err = new Error("kill EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      return realKill(pid, signal as never);
    }) as typeof process.kill);
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new URL(String(url)).port).toBe("55402");
      expect(new Headers(init?.headers).get("x-codeium-csrf-token")).toBe("elevated-token");
      if (String(url).endsWith("/StartCascade")) return Response.json({ cascadeId: "eperm-win-session" });
      return Response.json({});
    });
    try {
      await driver.start(host);
      const created = await driver.createSession({ cwd: home });
      expect(created.nativeId).toBe("eperm-win-session");
    } finally {
      await driver.stop();
      killSpy.mockRestore();
      request.mockRestore();
    }
  });

  it("auto-launches Antigravity Desktop when closed and completes createSession once the hub comes online", async () => {
    const home = makeTempDir("ls-desktop-autolaunch-");
    const data = join(home, ".gemini", "antigravity");
    mkdirSync(join(data, "daemon"), { recursive: true });
    writeFileSync(join(data, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_TEST\n");
    const launcher = join(home, "fake-antigravity.sh");
    writeFileSync(
      launcher,
      `#!/bin/sh\ncat > "${join(data, "daemon", "hub_55499.json")}" <<'EOF'\n{"pid":${process.pid},"httpPort":55499,"csrfToken":"autolaunch-token","lsVersion":"2.35.1"}\nEOF\n`,
      { mode: 0o755 },
    );
    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: {
        PATH: "",
        HOME: home,
        LINKSHELL_HOME: home,
        ANTIGRAVITY_APP_DATA_DIR: data,
        LINKSHELL_ANTIGRAVITY_APP_PATH: launcher,
      },
    });
    const { host } = makeMockHost();
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new URL(String(url)).port).toBe("55499");
      expect(new Headers(init?.headers).get("x-codeium-csrf-token")).toBe("autolaunch-token");
      if (String(url).endsWith("/StartCascade")) return Response.json({ cascadeId: "autolaunched-session" });
      return Response.json({});
    });
    try {
      await driver.start(host);
      const created = await driver.createSession({ cwd: home });
      expect(created.nativeId).toBe("autolaunched-session");
    } finally {
      await driver.stop();
      request.mockRestore();
    }
  });

  it("registers agy separately from antigravity desktop with no login gate", () => {
    const byId = new Map(ACP_AGENTS.map((spec) => [spec.id, spec]));
    expect(byId.has("antigravity")).toBe(true);
    expect(byId.has("agy")).toBe(true);
    expect(agySpec({ PATH: "" })).toMatchObject({
      id: "agy",
      label: "AGY",
      command: "agy",
      args: ["acp"],
      discover: true,
    });
    expect(agySpec({ PATH: "" }).authStatus).toBeUndefined();

    const driverList = defaultDrivers({
      hostVersion: "test",
      codexSocket: join(tmpdir(), "unused.sock"),
      env: { PATH: "" },
    });
    expect(driverList.some((d) => d.id === "antigravity")).toBe(true);
    expect(driverList.some((d) => d.id === "agy")).toBe(true);
  });

  it("maps Antigravity interaction permission requests for agy as well", () => {
    const params = {
      sessionId: "s-1",
      toolCall: { toolCallId: "interaction_7", title: "选择运行方式" },
      options: [
        { optionId: "a", name: "本地" },
        { optionId: "b", name: "远端" },
      ],
    };
    const interaction = antigravityInteraction("session/request_permission", params);
    expect(interaction).toBeTypeOf("function");
    const mapped = interaction!("req-7");
    expect(mapped.answer([{ id: "interaction_7", values: ["b"] }])).toEqual({
      outcome: { outcome: "selected", optionId: "b" },
    });
  });

  it("separates CLI sessions from desktop-only sessions, previews model efforts, and splits combined model IDs", async () => {
    const root = makeTempDir("ls-agy-e2e-");
    const home = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(join(home, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity", "brain", "desktop-only-id"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity", "brain", "same-name-id"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(home, ".gemini", "antigravity-cli", "conversations", "cli-only-id.db"), "");
    // agy's own database says whose each conversation is; a folder of the same name in the desktop's data says nothing.
    writeCliSummaries(join(home, ".gemini", "antigravity-cli"), [
      { id: "cli-only-id", appDataDir: "antigravity-cli" },
      { id: "desktop-only-id", appDataDir: "antigravity" },
    ]);

    const agyBin = makeFakeAgyBinary(binDir, {
      listedSessions: [
        { sessionId: "cli-only-id", cwd: root, title: "CLI Session" },
        { sessionId: "desktop-only-id", cwd: root, title: "Desktop Session" },
        { sessionId: "same-name-id", cwd: root, title: "Listed by agy, also a folder in the desktop's data" },
      ],
    });

    const driver = new AgyDriver({
      hostVersion: "test",
      env: { ...process.env, HOME: home, LINKSHELL_AGY_PATH: agyBin },
    });
    drivers.push(driver);
    const { host, updates, waitForTurnEnd } = makeMockHost();

    const status = await driver.start(host);
    expect(status).toEqual({ installed: true, version: "1.5.14" });
    // Auth is never gated or assumed missing before trying ACP.
    expect(await driver.authStatus()).toEqual({ state: "unknown" });

    // Cold-start listModels works before creating any session.
    const cold = await driver.listModels(root);
    expect(cold.models.map((m) => m.value)).toEqual(["gemini-4-neon", "gemini-3.8-flash", "gemini-pro-orchestrator-neon"]);
    expect(cold.config?.find((c) => c.id === "thought_level")?.values.map((v) => v.value)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(cold.config?.find((c) => c.id === "mode")?.values.map((v) => v.value)).toContain("plan");

    // Previewing a different model adjusts thought_level choices accurately.
    const flashPreview = await driver.listModels(root, "gemini-3.8-flash");
    expect(flashPreview.config?.find((c) => c.id === "thought_level")?.values.map((v) => v.value)).toEqual(["low", "high"]);
    const orchPreview = await driver.listModels(root, "gemini-pro-orchestrator-neon");
    expect(orchPreview.config?.find((c) => c.id === "thought_level")).toBeUndefined();

    // Sessions agy's database marks as the desktop's are left to the antigravity driver; what agy lists otherwise exists.
    const sessions = await driver.listSessions(20);
    expect(sessions.map((s) => s.nativeId)).toEqual(["cli-only-id", "same-name-id"]);
    expect(driver.nativeSessionAvailability("cli-only-id", root)).toBe("available");
    expect(driver.nativeSessionAvailability("same-name-id", root)).toBe("available");
    expect(driver.nativeSessionAvailability("desktop-only-id", root)).toBe("missing");

    // Combined model IDs (e.g. from legacy preferences) split cleanly into base model + thought_level.
    const created = await driver.createSession({ cwd: root, model: "gemini-4-neon-xhigh" });
    expect(created.nativeId).toBe("cli-session-new");
    await driver.setConfig(created.nativeId, "mode", "plan");
    await driver.prompt(created.nativeId, [{ type: "text", text: "hi" }], "msg-1");
    await waitForTurnEnd(created.nativeId);

    const agentText = updates
      .map((entry) => entry.update as { sessionUpdate?: string; content?: { text?: string } })
      .filter((u) => u.sessionUpdate === "agent_message_chunk")
      .map((u) => u.content?.text ?? "")
      .join("");
    expect(agentText).toContain("model=gemini-4-neon thought=xhigh mode=plan");
  });

  it("works with CC-Switch / custom providers without official login or `agy models` support", async () => {
    const root = makeTempDir("ls-agy-ccswitch-");
    const home = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const agyBin = makeFakeAgyBinary(binDir, {
      failModels: true,
      customModels: [{ value: "cc-switch-custom-model", name: "CC Switch Model" }],
    });

    const driver = new AgyDriver({
      hostVersion: "test",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        LINKSHELL_AGY_PATH: agyBin,
      },
    });
    drivers.push(driver);
    const { host, updates, waitForTurnEnd } = makeMockHost();

    expect(await driver.start(host)).toEqual({ installed: true, version: "1.5.14" });
    expect(await driver.authStatus()).toEqual({ state: "unknown" });
    // Failing `agy models` degrades gracefully to empty list instead of throwing.
    expect(await driver.listModels(root)).toEqual({ models: [] });

    // Creating a session still works and learns the live custom model list from ACP.
    const created = await driver.createSession({ cwd: root });
    const afterCreate = await driver.listModels(root);
    expect(afterCreate.models).toEqual([{ value: "cc-switch-custom-model", name: "CC Switch Model" }]);

    await driver.prompt(created.nativeId, [{ type: "text", text: "hello" }], "msg-1");
    await waitForTurnEnd(created.nativeId);
    const agentText = updates
      .map((entry) => entry.update as { sessionUpdate?: string; content?: { text?: string } })
      .filter((u) => u.sessionUpdate === "agent_message_chunk")
      .map((u) => u.content?.text ?? "")
      .join("");
    expect(agentText).toContain("model=cc-switch-custom-model");
  });

  it("supports read-only side chats with transcript context, follow-up reuse, hidden discovery, and cleanup on close", async () => {
    const root = makeTempDir("ls-agy-side-");
    const home = join(root, "home");
    const binDir = join(root, "bin");
    const logsDir = join(home, ".gemini", "antigravity-cli", "brain", "main-sess-1", ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(logsDir, "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Please inspect MAIN_CTX_TOKEN</USER_REQUEST>" }) + "\n",
    );

    const agyBin = makeFakeAgyBinary(binDir);
    const driver = new AgyDriver({
      hostVersion: "test",
      env: { ...process.env, HOME: home, LINKSHELL_AGY_PATH: agyBin },
    });
    drivers.push(driver);
    const { host } = makeMockHost();
    await driver.start(host);
    expect(driver.capabilities.side).toBe(true);

    const chunks1: string[] = [];
    const activities1: string[] = [];
    await driver.sideAsk(
      "main-sess-1",
      { sideId: "s-1", cwd: root, question: "What token?", history: [] },
      { text: (d) => chunks1.push(d), activity: (a) => activities1.push(a) },
      new AbortController().signal,
    );
    expect(chunks1.join("")).toBe("SIDE_OK:HAS_CTX");
    expect(activities1).toContain("Reading context");

    // Ephemeral side conversation stays hidden from session discovery.
    const sideConvId = "side-conv-11111111-2222-3333-4444-555555555555";
    const sideDb = join(home, ".gemini", "antigravity-cli", "conversations", `${sideConvId}.db`);
    expect(existsSync(sideDb)).toBe(true);
    expect(driver.nativeSessionAvailability(sideConvId, root)).toBe("missing");

    // Follow-up reuses the same side conversation.
    const chunks2: string[] = [];
    await driver.sideAsk(
      "main-sess-1",
      { sideId: "s-1", cwd: root, question: "And next?", history: [{ question: "What token?", answer: "SIDE_OK:HAS_CTX" }] },
      { text: (d) => chunks2.push(d), activity: () => {} },
      new AbortController().signal,
    );
    expect(chunks2.join("")).toBe("FOLLOWUP:And next?");

    // Closing cleans up ephemeral side files.
    await driver.sideClose("main-sess-1", "s-1");
    expect(existsSync(sideDb)).toBe(false);
  });

  it("handles interrupt-and-send cleanly without emitting a false turn_failed error when ACP rejects with -32800", async () => {
    const root = makeTempDir("ls-agy-interrupt-");
    const home = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const agyBin = makeFakeAgyBinary(binDir, { cancelRejects: true });
    const driver = new AgyDriver({
      hostVersion: "test",
      env: { ...process.env, HOME: home, LINKSHELL_AGY_PATH: agyBin },
    });
    drivers.push(driver);
    const { host, updates, waitForTurnEnd } = makeMockHost();
    await driver.start(host);

    const created = await driver.createSession({ cwd: root });
    expect(await driver.prompt(created.nativeId, [{ type: "text", text: "HOLD_OPEN" }], "m-1")).toBe("started");
    expect(await driver.prompt(created.nativeId, [{ type: "text", text: "NEXT_AFTER_INTERRUPT" }], "m-2")).toBe("queued");

    await driver.sendQueuedNow(created.nativeId);
    await waitForTurnEnd(created.nativeId);
    // Wait for the queued follow-up turn to finish as well.
    await new Promise((resolve) => setTimeout(resolve, 250));

    const errors = updates.filter((u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "ls_error");
    expect(errors).toEqual([]);
    const agentText = updates
      .map((entry) => entry.update as { sessionUpdate?: string; content?: { text?: string } })
      .filter((u) => u.sessionUpdate === "agent_message_chunk")
      .map((u) => u.content?.text ?? "")
      .join("");
    expect(agentText).toContain("NEXT_AFTER_INTERRUPT");
  });

  it("maps swarm, run_workflow, single-agent invoke_subagent, and desktop DB child workers", async () => {
    // 1. ACP mapper handles swarm / run_workflow / Path
    const swarmAdd = normalizeAcpUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-swarm-1",
      name: "swarm",
      rawInput: { action: "add", name: "reviewer", brief: "Audit API layer", model: "gemini-4-neon" },
    });
    expect(swarmAdd).toMatchObject({
      sessionUpdate: "tool_call",
      detail: { type: "subagent", action: "spawn", agentType: "swarm", name: "reviewer", task: "Audit API layer", model: "gemini-4-neon" },
    });
    const readWithPath = normalizeAcpUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-read-1",
      name: "read_file",
      rawInput: { Path: "/tmp/demo.ts" },
    });
    expect(readWithPath).toMatchObject({ rawInput: { path: "/tmp/demo.ts" } });

    // 2. Desktop transcript parser maps swarm + single invoke_subagent + read_file/edit_file
    const root = makeTempDir("ls-agy-swarm-");
    const dataDir = join(root, "antigravity");
    const parentId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const dbWorkerId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const parentLogs = join(dataDir, "brain", parentId, ".system_generated", "logs");
    const workerLogs = join(dataDir, "brain", dbWorkerId, ".system_generated", "logs");
    mkdirSync(parentLogs, { recursive: true });
    mkdirSync(workerLogs, { recursive: true });

    const parentTranscript = join(parentLogs, "transcript.jsonl");
    writeFileSync(
      parentTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { id: "c1", name: "swarm", args: { action: "add", name: "worker", brief: "Build UI", model: "gemini-4-neon" } },
            { id: "c2", name: "invoke_subagent", args: { Role: "Researcher", Prompt: "Check docs", TypeName: "research", Model: "flash" } },
            { id: "c3", name: "read_file", args: { Path: "/tmp/a.ts" } },
          ],
        }),
        JSON.stringify({ step_index: 1, type: "GENERIC", content: "added worker" }),
        JSON.stringify({ step_index: 2, type: "GENERIC", content: "done" }),
        JSON.stringify({ step_index: 3, type: "GENERIC", content: "file content" }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(workerLogs, "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", content: "Swarm worker finished audit." }) + "\n",
    );

    const parsed = parseAntigravityTranscript(parentTranscript, 0);
    const toolCalls = parsed.items.flatMap((item) => item.updates).filter((u) => u.sessionUpdate === "tool_call");
    expect(toolCalls[0]).toMatchObject({
      detail: { type: "subagent", action: "spawn", agentType: "swarm", name: "worker", task: "Build UI", model: "gemini-4-neon" },
    });
    expect(toolCalls[1]).toMatchObject({
      detail: { type: "subagent", action: "spawn", agentType: "research", name: "Researcher", task: "Check docs", model: "flash" },
    });
    expect(toolCalls[2]).toMatchObject({ kind: "read", locations: [{ path: "/tmp/a.ts" }] });

    // 3. Desktop DB parent_conversation_id discovery nests Swarm workers whose output had no JSON conversationId
    const db = new DatabaseSync(join(dataDir, "conversation_summaries.db"));
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      parent_conversation_id TEXT,
      killed INTEGER
    )`);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      parentId, "Main Swarm Task", "2026-11-21T15:00:00Z", JSON.stringify([`file://${root}`]), "CASCADE_RUN_STATUS_IDLE", "", 0,
    );
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      dbWorkerId, "Audit Worker", "2026-11-21T15:01:00Z", JSON.stringify([`file://${root}`]), "CASCADE_RUN_STATUS_IDLE", parentId, 0,
    );
    db.close();

    const desktopDriver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: root, ANTIGRAVITY_APP_DATA_DIR: dataDir },
    });
    try {
      const { host } = makeMockHost();
      await desktopDriver.start(host);
      const history = await desktopDriver.attach(parentId, { cwd: root });
      const flat = history.flatMap((item) => item.updates);
      const dbSpawn = flat.find(
        (u) => u.sessionUpdate === "tool_call" && u.detail?.type === "subagent" && u.detail.nativeSessionId === dbWorkerId,
      );
      expect(dbSpawn).toMatchObject({
        sessionUpdate: "tool_call",
        title: "Audit Worker",
        detail: { type: "subagent", action: "spawn", agentType: "swarm", name: "Audit Worker", nativeSessionId: dbWorkerId },
      });
      const nestedMsg = flat.find(
        (u) => u.sessionUpdate === "agent_message_chunk" && u.parentToolCallId === (dbSpawn as { toolCallId: string }).toolCallId,
      );
      expect(nestedMsg).toMatchObject({ content: { type: "text", text: "Swarm worker finished audit." } });
    } finally {
      await desktopDriver.stop();
    }
  });

  it("propagates CancelCascadeInvocation failure honestly instead of falsely marking an active desktop turn idle", async () => {
    const home = makeTempDir("ls-agy-cancel-");
    const data = join(home, ".gemini", "antigravity");
    mkdirSync(join(data, "brain", "active-conv"), { recursive: true });
    mkdirSync(join(data, "daemon"), { recursive: true });
    writeFileSync(
      join(data, "daemon", "hub_55401.json"),
      JSON.stringify({ pid: process.pid, httpPort: 55401, csrfToken: "cancel-token" }),
      { mode: 0o600 },
    );
    writeFileSync(join(data, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_TEST\n");

    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: home, LINKSHELL_HOME: home, ANTIGRAVITY_APP_DATA_DIR: data },
    });
    const { host, updates } = makeMockHost();
    let failCancel = true;
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("/CancelCascadeInvocation")) {
        if (failCancel) return Response.json({ message: "server unavailable" }, { status: 503 });
        return Response.json({});
      }
      return Response.json({});
    });
    try {
      await driver.start(host);
      await driver.prompt("active-conv", [{ type: "text", text: "run long task" }], "c-msg-1");
      await expect(driver.cancel("active-conv")).rejects.toMatchObject({ appCode: "busy" });
      expect(updates.some(({ update }) => (update as { sessionUpdate: string; state?: string }).sessionUpdate === "ls_turn" && (update as { state?: string }).state === "ended")).toBe(false);

      failCancel = false;
      await expect(driver.cancel("active-conv")).resolves.toBeUndefined();
      expect(updates.some(({ update }) => (update as { sessionUpdate: string; state?: string; stopReason?: string }).sessionUpdate === "ls_turn" && (update as { stopReason?: string }).stopReason === "cancelled")).toBe(true);
    } finally {
      await driver.stop();
      request.mockRestore();
    }
  });

  it("advertises Turbo mode on agySpec/listModels and isolates --dangerously-skip-permissions per session", async () => {
    const dir = makeTempDir("ls-agy-turbo-");
    const bin = makeFakeAgyBinary(dir, { requestPermissionOnPrompt: true, includeAutoMode: true });
    const spec = agySpec({ LINKSHELL_AGY_PATH: bin });
    expect(spec.env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    expect(AGY_SKIP_PERMISSIONS_FLAG).toBe("--dangerously-skip-permissions");
    expect(
      pickAgyTurboAllowOption([
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      ]),
    ).toBe("allow_always");

    const driver = new AgyDriver({
      hostVersion: "test",
      env: { ...process.env, LINKSHELL_AGY_PATH: bin, HOME: dir },
    });
    drivers.push(driver);
    const { host, updates, waitForTurnEnd } = makeMockHost();
    await driver.start(host);

    const listed = await driver.listModels();
    const listedMode = listed.config?.find((opt) => opt.category === "mode");
    expect(listedMode?.values.map((v) => v.value)).toEqual(["default", "accept-edits", "auto", "plan", "turbo"]);

    const turboSession = await driver.createSession({ cwd: dir });
    const normalSession = await driver.createSession({ cwd: dir });
    await driver.setConfig(turboSession.nativeId, "model", "gemini-3.8-flash");
    await driver.setConfig(turboSession.nativeId, "mode", AGY_TURBO_MODE);

    const lastTurboConfig = [...updates]
      .reverse()
      .find((entry) => entry.nativeId === turboSession.nativeId && (entry.update as { sessionUpdate?: string }).sessionUpdate === "ls_config");
    const turboModeOpt = (lastTurboConfig?.update as { options?: { category?: string; current?: string; values?: { value: string }[] }[] })?.options?.find(
      (opt) => opt.category === "mode",
    );
    expect(turboModeOpt?.current).toBe("turbo");
    expect(turboModeOpt?.values?.some((v) => v.value === "turbo")).toBe(true);

    // Sending a prompt on the Turbo session runs on the --dangerously-skip-permissions process
    // and auto-approves any remaining permission request without emitting ls_permission.
    await driver.prompt(turboSession.nativeId, [{ type: "text", text: "go-turbo" }], "m-turbo-1");
    await waitForTurnEnd(turboSession.nativeId);
    const turboText = updates
      .filter((u) => u.nativeId === turboSession.nativeId && (u.update as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk")
      .map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")
      .join("");
    expect(turboText).toContain("model=gemini-3.8-flash");
    expect(turboText).toContain("skip=true");
    expect(turboText).toContain("perm=allow_always");
    expect(
      updates.some((u) => u.nativeId === turboSession.nativeId && (u.update as { sessionUpdate?: string }).sessionUpdate === "ls_permission"),
    ).toBe(false);

    // Switching back to a non-turbo mode migrates off the turbo connection cleanly.
    await driver.setConfig(turboSession.nativeId, "mode", "plan");
    updates.length = 0;
    await driver.prompt(turboSession.nativeId, [{ type: "text", text: "after-plan" }], "m-plan-1");
    await new Promise((r) => setTimeout(r, 80));
    const permPrompt = updates.find(
      (u) => u.nativeId === turboSession.nativeId && (u.update as { sessionUpdate?: string }).sessionUpdate === "ls_permission",
    );
    expect(permPrompt).toBeDefined();
    await driver.respondPermission(
      turboSession.nativeId,
      (permPrompt!.update as { requestId: string }).requestId,
      "allow_once",
    );
    await waitForTurnEnd(turboSession.nativeId);
    const planText = updates
      .filter((u) => u.nativeId === turboSession.nativeId && (u.update as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk")
      .map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")
      .join("");
    expect(planText).toContain("mode=plan");
    expect(planText).toContain("skip=false");

    // Sibling session remained unaffected in normal mode.
    updates.length = 0;
    await driver.prompt(normalSession.nativeId, [{ type: "text", text: "stay-normal" }], "m-normal-1");
    await new Promise((r) => setTimeout(r, 80));
    const normalPerm = updates.find(
      (u) => u.nativeId === normalSession.nativeId && (u.update as { sessionUpdate?: string }).sessionUpdate === "ls_permission",
    );
    expect(normalPerm).toBeDefined();
    await driver.respondPermission(
      normalSession.nativeId,
      (normalPerm!.update as { requestId: string }).requestId,
      "allow_once",
    );
    await waitForTurnEnd(normalSession.nativeId);
    const normalText = updates
      .filter((u) => u.nativeId === normalSession.nativeId && (u.update as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk")
      .map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")
      .join("");
    expect(normalText).toContain("skip=false");
  });

  it("falls back smoothly to client auto-approve when --dangerously-skip-permissions is unsupported and handles missing auto mode", async () => {
    const dir = makeTempDir("ls-agy-turbo-fallback-");
    const bin = makeFakeAgyBinary(dir, {
      rejectTurboFlag: true,
      requestPermissionOnPrompt: true,
      includeAutoMode: false,
    });
    const driver = new AgyDriver({
      hostVersion: "test",
      env: { ...process.env, LINKSHELL_AGY_PATH: bin, HOME: dir },
    });
    drivers.push(driver);
    const { host, updates, waitForTurnEnd } = makeMockHost();
    await driver.start(host);

    const session = await driver.createSession({ cwd: dir });
    // Requesting unsupported `auto` degrades gracefully to `default` instead of throwing.
    await expect(driver.setConfig(session.nativeId, "mode", "auto")).resolves.toBeUndefined();

    // Switching to Turbo on an older CLI that rejects `--dangerously-skip-permissions`
    // succeeds seamlessly via client-side auto-approval.
    await expect(driver.setConfig(session.nativeId, "mode", AGY_TURBO_MODE)).resolves.toBeUndefined();
    await driver.prompt(session.nativeId, [{ type: "text", text: "fallback-turbo" }], "m-fb-1");
    await waitForTurnEnd(session.nativeId);
    const replyText = updates
      .filter((u) => u.nativeId === session.nativeId && (u.update as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk")
      .map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")
      .join("");
    expect(replyText).toContain("skip=false");
    expect(replyText).toContain("perm=allow_always");
  });

  it("exposes Request Review / Auto / Turbo on Antigravity Desktop, sends EAGER policy, and auto-approves permissions in Turbo", async () => {
    expect(desktopModeFromPolicy("CASCADE_COMMANDS_AUTO_EXECUTION_EAGER")).toBe("turbo");
    expect(desktopModeFromPolicy("CASCADE_COMMANDS_AUTO_EXECUTION_AUTO")).toBe("auto");
    expect(desktopModeFromPolicy("CASCADE_COMMANDS_AUTO_EXECUTION_OFF")).toBe("request-review");
    expect(policyFromDesktopMode("turbo")).toBe("CASCADE_COMMANDS_AUTO_EXECUTION_EAGER");
    expect(policyFromDesktopMode("auto")).toBe("CASCADE_COMMANDS_AUTO_EXECUTION_AUTO");
    expect(policyFromDesktopMode("request-review")).toBe("CASCADE_COMMANDS_AUTO_EXECUTION_OFF");

    const home = makeTempDir("ls-agy-desktop-turbo-");
    const data = join(home, ".gemini", "antigravity");
    mkdirSync(join(data, "brain", "desk-conv"), { recursive: true });
    mkdirSync(join(data, "daemon"), { recursive: true });
    writeFileSync(
      join(data, "daemon", "hub_55402.json"),
      JSON.stringify({ pid: process.pid, httpPort: 55402, csrfToken: "turbo-token" }),
      { mode: 0o600 },
    );
    writeFileSync(join(data, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_NEON_HIGH\n");

    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: home, LINKSHELL_HOME: home, ANTIGRAVITY_APP_DATA_DIR: data },
    });
    const { host, updates } = makeMockHost();
    const sentBodies: Record<string, unknown>[] = [];
    const interactions: Record<string, unknown>[] = [];
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const endpoint = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (endpoint.endsWith("/GetCascadeModelConfigData")) {
        return Response.json({
          clientModelConfigs: [{ label: "Gemini 4 Neon (High)", modelOrAlias: { model: "MODEL_NEON_HIGH" } }],
        });
      }
      if (endpoint.endsWith("/GetCascadeTrajectoryGeneratorMetadata")) {
        return Response.json({
          generatorMetadata: [
            {
              plannerConfig: {
                planModel: "MODEL_NEON_HIGH",
                toolConfig: { runCommand: { autoCommandConfig: { autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_OFF" } } },
              },
            },
          ],
        });
      }
      if (endpoint.endsWith("/SendUserCascadeMessage")) {
        sentBodies.push(body);
        return Response.json({});
      }
      if (endpoint.endsWith("/GetCascadeTrajectorySteps")) {
        return Response.json({
          steps: [
            {
              status: "CORTEX_STEP_STATUS_WAITING",
              metadata: { sourceTrajectoryStepInfo: { trajectoryId: "traj-1", stepIndex: 3 } },
              requestedInteraction: { runCommand: { proposedCommandLine: "pnpm test" } },
            },
          ],
        });
      }
      if (endpoint.endsWith("/HandleCascadeUserInteraction")) {
        interactions.push(body);
        return Response.json({});
      }
      return Response.json({});
    });

    try {
      await driver.start(host);
      expect(driver.capabilities.modes).toBe(true);

      const models = await driver.listModels();
      const modeOption = models.config?.find((opt) => opt.category === "mode");
      expect(modeOption?.values.map((v) => v.value)).toEqual(["request-review", "auto", "turbo"]);
      expect(modeOption?.current).toBe("request-review");

      await driver.attach("desk-conv", { cwd: home });
      await driver.setConfig("desk-conv", "mode", "turbo");

      const latestConfig = [...updates]
        .reverse()
        .find((u) => u.nativeId === "desk-conv" && (u.update as { sessionUpdate?: string }).sessionUpdate === "ls_config");
      const modeOpt = (latestConfig?.update as { options?: { category?: string; current?: string }[] })?.options?.find(
        (opt) => opt.category === "mode",
      );
      expect(modeOpt?.current).toBe("turbo");

      await driver.prompt("desk-conv", [{ type: "text", text: "run tests in turbo" }], "desk-msg-1");
      expect(sentBodies.length).toBe(1);
      expect(
        (
          sentBodies[0] as {
            cascadeConfig?: { plannerConfig?: { toolConfig?: { runCommand?: { autoCommandConfig?: { autoExecutionPolicy?: string } } } } };
          }
        ).cascadeConfig?.plannerConfig?.toolConfig?.runCommand?.autoCommandConfig?.autoExecutionPolicy,
      ).toBe("CASCADE_COMMANDS_AUTO_EXECUTION_EAGER");

      // Wait for pollDesktopInteractions to observe the waiting runCommand step and auto-approve it.
      await new Promise((r) => setTimeout(r, 1700));
      expect(interactions.some((payload) => (payload.interaction as { runCommand?: { confirm?: boolean } })?.runCommand?.confirm === true)).toBe(
        true,
      );
      expect(
        updates.some((u) => u.nativeId === "desk-conv" && (u.update as { sessionUpdate?: string }).sessionUpdate === "ls_permission"),
      ).toBe(false);
    } finally {
      await driver.stop();
      request.mockRestore();
    }
  });

  it("excludes CLI child/killed conversations recorded in antigravity-cli conversation_summaries.db from AgyDriver.nativeSessionAvailability", async () => {
    const dir = makeTempDir("ls-agy-cli-children-");
    const cliDir = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(cliDir, "conversations"), { recursive: true });
    const topId = "cli-top-1";
    const childId = "cli-child-1";
    const cpChildId = "cli-cp-child-1";
    writeFileSync(join(cliDir, "conversations", `${topId}.db`), "top");
    writeFileSync(join(cliDir, "conversations", `${childId}.db`), "child");
    writeFileSync(join(cliDir, "conversations", `${cpChildId}.db`), "cp-child");
    const db = new DatabaseSync(join(cliDir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        killed INTEGER
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)`).run(topId, "", 0, "", 0);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)`).run(childId, topId, 1, "DeepCoder", 0);
    db.prepare(`INSERT INTO conversation_parents VALUES (?, ?)`).run(cpChildId, topId);
    db.close();

    const driver = new AgyDriver({ hostVersion: "test", env: { HOME: dir, PATH: "" } });
    expect(driver.nativeSessionAvailability(topId, dir)).toBe("available");
    expect(driver.nativeSessionAvailability(childId, dir)).toBe("missing");
    expect(driver.nativeSessionAvailability(cpChildId, dir)).toBe("missing");
  });
});

describe("AgyDriver session availability", () => {
  function storageDriver(home: string, log: string[] = []): AgyDriver {
    const driver = new AgyDriver({ hostVersion: "test", env: { HOME: home, PATH: "" } });
    (driver as unknown as { host: Pick<DriverHost, "log"> }).host = { log: (message) => log.push(message) };
    return driver;
  }

  it("never takes a file in the desktop's folder, or the absence of agy's own, for a deleted session", () => {
    const home = makeTempDir("ls-agy-avail-");
    const desktopDir = join(home, ".gemini", "antigravity");
    mkdirSync(join(desktopDir, "brain", "in-desktop-folder"), { recursive: true });
    mkdirSync(join(desktopDir, "conversations"), { recursive: true });
    writeFileSync(join(desktopDir, "conversations", "in-desktop-pb.pb"), "");
    writeFileSync(join(desktopDir, "conversations", "in-desktop-db.db"), "");

    // agy's data folder doesn't exist at all (moved by --app-data-dir, renamed upstream, or merged into the desktop's).
    const driver = storageDriver(home);
    for (const id of ["in-desktop-folder", "in-desktop-pb", "in-desktop-db", "nowhere"]) {
      expect(driver.nativeSessionAvailability(id, home)).toBe("unknown");
    }
    // The host shows the session in a turn: files lag it.
    expect(driver.nativeSessionAvailability("nowhere", home, true)).toBe("unknown");

    // agy's own files raise the answer, also when the desktop's folder has the same names.
    const cliDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(cliDir, "conversations"), { recursive: true });
    mkdirSync(join(cliDir, "brain", "in-desktop-folder"), { recursive: true });
    writeFileSync(join(cliDir, "conversations", "in-desktop-db.db"), "");
    expect(driver.nativeSessionAvailability("in-desktop-folder", home)).toBe("available");
    expect(driver.nativeSessionAvailability("in-desktop-db", home)).toBe("available");
    expect(driver.nativeSessionAvailability("in-desktop-pb", home)).toBe("unknown");
  });

  it("leaves a session to the desktop driver only when agy's database marks it as the desktop's", () => {
    const home = makeTempDir("ls-agy-marks-");
    const cliDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(cliDir, "conversations"), { recursive: true });
    for (const id of ["own", "desktops", "unmarked", "new-app", "disagreeing"]) writeFileSync(join(cliDir, "conversations", `${id}.db`), "");
    writeCliSummaries(cliDir, [
      { id: "own", appDataDir: "antigravity-cli" },
      { id: "desktops", appDataDir: "antigravity" },
      { id: "desktops-no-file", appDataDir: "antigravity-ide" },
      { id: "unmarked" },
      { id: "new-app", appDataDir: "antigravity-web" },
      { id: "new-source-no-file", source: "CORTEX_TRAJECTORY_SOURCE_SDK", appDataDir: "antigravity-cli" },
      { id: "disagreeing", source: "CORTEX_TRAJECTORY_SOURCE_CLI", appDataDir: "antigravity" },
    ]);
    const log: string[] = [];
    const driver = storageDriver(home, log);

    expect(driver.nativeSessionAvailability("own", home)).toBe("available");
    expect(driver.nativeSessionAvailability("desktops", home)).toBe("missing");
    expect(driver.nativeSessionAvailability("desktops-no-file", home)).toBe("missing");
    expect(driver.nativeSessionAvailability("unmarked", home)).toBe("available");
    // Values this version has never seen exclude nothing: the files decide, or nothing does.
    expect(driver.nativeSessionAvailability("new-app", home)).toBe("available");
    expect(driver.nativeSessionAvailability("disagreeing", home)).toBe("available");
    expect(driver.nativeSessionAvailability("new-source-no-file", home)).toBe("unknown");
    expect(log.filter((line) => line.includes("app_data_dir=antigravity-web"))).toHaveLength(1);
    expect(log.filter((line) => line.includes("source=CORTEX_TRAJECTORY_SOURCE_SDK"))).toHaveLength(1);
  });

  it("doesn't read \"antigravity\" as another app's name in a database where agy marks no row as its own", () => {
    const home = makeTempDir("ls-agy-shared-");
    const cliDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(cliDir, "conversations"), { recursive: true });
    writeFileSync(join(cliDir, "conversations", "with-file.db"), "");
    // What a folder shared by both apps would look like: every row carries the one name.
    writeCliSummaries(cliDir, [
      { id: "with-file", appDataDir: "antigravity" },
      { id: "without-file", appDataDir: "antigravity" },
    ]);
    const driver = storageDriver(home);
    expect(driver.nativeSessionAvailability("with-file", home)).toBe("available");
    expect(driver.nativeSessionAvailability("without-file", home)).toBe("unknown");
  });

  it("takes empty, NULL and absent child columns for \"not a child\", as agy 1.5.31 writes them", () => {
    const home = makeTempDir("ls-agy-nochild-");
    const cliDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(cliDir, "conversations"), { recursive: true });
    for (const id of ["empty", "nulls", "killed", "bare"]) writeFileSync(join(cliDir, "conversations", `${id}.db`), "");
    writeCliSummaries(cliDir, [{ id: "empty", appDataDir: "antigravity-cli" }, { id: "killed", appDataDir: "antigravity-cli", killed: 1 }]);
    const db = new DatabaseSync(join(cliDir, "conversation_summaries.db"));
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL)`).run("nulls");
    db.close();
    const driver = storageDriver(home);
    expect(driver.nativeSessionAvailability("empty", home)).toBe("available");
    expect(driver.nativeSessionAvailability("nulls", home)).toBe("available");
    expect(driver.nativeSessionAvailability("killed", home)).toBe("missing");

    // A database with none of the child columns, and a conversation_parents of another shape.
    const bareHome = makeTempDir("ls-agy-bare-");
    const bareDir = join(bareHome, ".gemini", "antigravity-cli");
    mkdirSync(join(bareDir, "conversations"), { recursive: true });
    writeFileSync(join(bareDir, "conversations", "bare.db"), "");
    const bare = new DatabaseSync(join(bareDir, "conversation_summaries.db"));
    bare.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT); CREATE TABLE conversation_parents (child TEXT, parent TEXT);`);
    bare.prepare(`INSERT INTO conversation_summaries VALUES (?, ?)`).run("bare", "");
    bare.prepare(`INSERT INTO conversation_parents VALUES (?, ?)`).run("bare", "someone");
    bare.close();
    expect(storageDriver(bareHome).nativeSessionAvailability("bare", bareHome)).toBe("available");

    // Not a database at all.
    const brokenHome = makeTempDir("ls-agy-broken-");
    const brokenDir = join(brokenHome, ".gemini", "antigravity-cli");
    mkdirSync(join(brokenDir, "brain", "kept"), { recursive: true });
    writeFileSync(join(brokenDir, "conversation_summaries.db"), "not sqlite");
    const broken = storageDriver(brokenHome);
    expect(broken.nativeSessionAvailability("kept", brokenHome)).toBe("available");
    expect(broken.nativeSessionAvailability("absent", brokenHome)).toBe("unknown");
  });

  it("emits Antigravity contextWindow + usedTokens on transcript parse and live TranscriptTail, even when a trailing planner step has 0 tokens", () => {
    expect(antigravityContextWindow("gemini-4-neon-xhigh")).toBe(1_000_000);
    expect(antigravityContextWindow("Gemini 4 Carbon (High)")).toBe(1_000_000);
    expect(antigravityContextWindow("claude-opus-4-6")).toBe(200_000);
    expect(antigravityContextWindow("claude-sonnet-4-6[1m]")).toBe(1_000_000);
    expect(antigravityContextWindow("gpt-oss-120b-medium")).toBe(128_000);
    expect(
      antigravityContextWindow("MODEL_CUSTOM", new Map([["MODEL_CUSTOM", 512_000]])),
    ).toBe(512_000);

    const dir = makeTempDir("ls-agy-context-window-");
    const transcriptPath = join(dir, "transcript.jsonl");
    const initialLines = [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        content: "Inspect the codebase",
        created_at: "2026-12-25T01:00:00Z",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        input_tokens: 13_166,
        cache_read_tokens: 78_170,
        output_tokens: 621,
        content: "Working on it.",
        created_at: "2026-12-25T01:00:05Z",
      }),
      // Trailing running/streaming step whose tokens are not reported yet
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        model: "gemini-4-neon-xhigh",
        thinking: "Still thinking...",
        created_at: "2026-12-25T01:00:09Z",
      }),
    ];
    writeFileSync(transcriptPath, `${initialLines.join("\n")}\n`, "utf8");

    const parsed = parseAntigravityTranscript(transcriptPath);
    const usageUpdates = parsed.items
      .flatMap((item) => item.updates)
      .filter((u) => u.sessionUpdate === "usage_update");
    expect(usageUpdates).toHaveLength(1);
    expect(usageUpdates[0]).toMatchObject({
      sessionUpdate: "usage_update",
      usedTokens: 91_336,
      contextWindow: 1_000_000,
      accounting: {
        id: "agy:step:2",
        scope: "turn",
        model: "gemini-4-neon-xhigh",
      },
      tokens: {
        inputTokens: 13_166,
        cachedReadTokens: 78_170,
        outputTokens: 621,
        totalTokens: 91_957,
      },
    });

    // Incremental TranscriptTail update switches to a Claude model and updates contextWindow to 200k
    const tail = new TranscriptTail(transcriptPath, parsed.state, parsed.endOffset);
    writeFileSync(
      transcriptPath,
      `${initialLines.join("\n")}\n${JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "claude-opus-4-6",
        input_tokens: 10_000,
        cache_read_tokens: 50_000,
        output_tokens: 400,
        content: "Done.",
        created_at: "2026-12-25T01:00:15Z",
      })}\n`,
      "utf8",
    );
    const tailed = tail.read(transcriptPath);
    const tailUsage = tailed.items
      .flatMap((item) => item.updates)
      .filter((u) => u.sessionUpdate === "usage_update");
    expect(tailUsage).toHaveLength(1);
    expect(tailUsage[0]).toMatchObject({
      sessionUpdate: "usage_update",
      usedTokens: 60_000,
      contextWindow: 200_000,
    });
  });
});

