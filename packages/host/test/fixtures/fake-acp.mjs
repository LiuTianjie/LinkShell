#!/usr/bin/env node
// A stand-in ACP agent (newline-delimited JSON-RPC over stdio) that behaves
// like the real ones LinkShell talks to: sessions persist across restarts
// (FAKE_ACP_STORE), session/load replays history with message ids, prompts
// stream thought + message chunks, "RUN" asks for permission, "SLOW" streams
// slowly so it can be cancelled or steered.
//
//   FAKE_ACP_MESSAGE_IDS=0   omit messageId (like agents that don't send them)
//   FAKE_ACP_STEERING=1      advertise Claude-style prompt queueing (steer)
//   FAKE_ACP_FAIL_AUTH=1     every prompt fails with an auth error
//   FAKE_ACP_CLAUDE_DIR=dir  Claude mode: sessions are Claude Code transcripts
//                            under dir/projects, like claude-agent-acp
//   FAKE_ACP_RESUMED_MODELS=json  the model options a loaded or resumed session
//                            reports instead (a Claude run with another API's settings)
//   FAKE_ACP_CLAUDE_RESUME_LOG=file  Claude mode: the session, cwd and `_meta` of each session/resume
//   FAKE_ACP_AUTH_METHODS=json    the sign-in methods declared at initialize
//   FAKE_ACP_INIT_META=json       `_meta` of the initialize result
//   FAKE_ACP_MISSING_METHODS=a,b  methods answered Method not found, whatever is declared
//   FAKE_ACP_MODES=a,b,c          the session modes' ids (default,plan,yolo)
//   FAKE_ACP_META_USAGE=json      a prompt's token counts, answered in `_meta.usage`
//   FAKE_ACP_OPEN_LOG=file        `_meta` of each request that opens a session
//   FAKE_ACP_PERMISSION_LOG=file  the option each permission request was answered with
//   FAKE_ACP_SESSION_OPTIONS=1    advertise `sessionCapabilities.options` and handle `session/options`
//   FAKE_ACP_CLAUDE_SETTINGS_MODELS=1  derive model options from `FAKE_ACP_CLAUDE_DIR/settings.json` env vars
// A session opened with `_meta.yoloMode: true` asks no permission (false: asks again).
// Prompts: "UNKNOWN_KINDS" sends updates, notifications and a request nobody
// knows; "MODE_UPDATE" says a mode change as a message; "XAI_UPDATES" sends
// `_x.ai/session/update` notifications.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  process.stdout.write("fake-acp 1.2.3\n");
  process.exit(0);
}

const withIds = process.env.FAKE_ACP_MESSAGE_IDS !== "0";
const steering = process.env.FAKE_ACP_STEERING === "1";
const storePath = process.env.FAKE_ACP_STORE;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const claudeDir = process.env.FAKE_ACP_CLAUDE_DIR;
let initialized = false;

// ── Claude mode: transcripts are the store ──
function transcriptPath(sessionId, cwd) {
  const projects = join(claudeDir, "projects");
  // Like Claude: a session is opened from the project folder of the directory it is given, when it has a copy there.
  const given = cwd && existsSync(cwd) ? join(projects, realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`) : undefined;
  if (given && existsSync(given)) return given;
  if (existsSync(projects)) {
    for (const dir of readdirSync(projects)) {
      const candidate = join(projects, dir, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  }
  // Claude keys projects by the canonical path, like the TUI's process.cwd().
  const canonical = cwd && existsSync(cwd) ? realpathSync(cwd) : cwd;
  return canonical ? join(projects, canonical.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`) : undefined;
}
function appendTranscript(sessionId, cwd, entry) {
  const path = transcriptPath(sessionId, cwd);
  mkdirSync(join(path, ".."), { recursive: true });
  const line = JSON.stringify({ isSidechain: false, sessionId, cwd, entrypoint: "sdk-ts", timestamp: new Date().toISOString(), ...entry }) + "\n";
  const flush = () => appendFileSync(path, line);
  if (process.env.FAKE_ACP_TRANSCRIPT_DELAY) setTimeout(flush, Number(process.env.FAKE_ACP_TRANSCRIPT_DELAY));
  else flush();
}
// Like the Agent SDK under claude-agent-acp: a session's cwd is looked for in
// the transcript's first 64 KB only, and one placed nowhere is left out, unless
// the list is of one directory (`cwd`), which places it there.
function claudeSessions(cwd) {
  const projects = join(claudeDir, "projects");
  if (!existsSync(projects)) return [];
  const found = [];
  for (const dir of readdirSync(projects)) {
    if (cwd && dir !== cwd.replace(/[^a-zA-Z0-9]/g, "-")) continue;
    for (const file of readdirSync(join(projects, dir))) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(projects, dir, file);
      const raw = readFileSync(path);
      const lines = raw.toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const first = lines.find((l) => l.type === "user");
      const title = lines.findLast?.((l) => l.type === "ai-title")?.aiTitle ?? (typeof first?.message?.content === "string" ? first.message.content : null);
      let placed = first?.cwd ?? "/";
      if (first?.cwd && !/"cwd":"[^"]*"/.test(raw.subarray(0, 64 * 1024).toString("utf8"))) {
        if (!cwd) continue;
        placed = cwd;
      }
      found.push({ sessionId: file.replace(/\.jsonl$/, ""), cwd: placed, title, updatedAt: new Date(statSync(path).mtimeMs).toISOString() });
    }
  }
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** sessionId -> { cwd, title, updatedAt, mode, model, history: [{role, id, text, tool?}] } */
const sessions = storePath && existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")) : {};
const loaded = new Set();
let authenticated = false;
function requireAuth() {
  if (process.env.FAKE_ACP_SIGNED_OUT === "1" ||
      (process.env.FAKE_ACP_CACHED_AUTH === "1" && (!authenticated || process.env.FAKE_ACP_REJECT_AUTH === "1"))) {
    throw { code: -32000, message: "Authentication required", data: "no auth method id provided" };
  }
}
const modeIds = (process.env.FAKE_ACP_MODES ?? "default,plan,yolo").split(",");
const missingMethods = new Set((process.env.FAKE_ACP_MISSING_METHODS ?? "").split(",").filter(Boolean));
const yolo = new Set(); // sessions told `_meta.yoloMode: true` when opened
function opened(method, params) {
  if (process.env.FAKE_ACP_OPEN_LOG) appendFileSync(process.env.FAKE_ACP_OPEN_LOG, `${method} ${JSON.stringify(params._meta ?? null)}\n`);
  const sessionId = params.sessionId;
  if (sessionId && params._meta?.yoloMode === true) yolo.add(sessionId);
  if (sessionId && params._meta?.yoloMode === false) yolo.delete(sessionId);
}
const running = new Map(); // sessionId -> { cancelled, handedOff }
const pendingClientRequests = new Map();
let nextId = 1;
let messageCounter = Object.values(sessions).reduce((n, s) => n + s.history.length, 0);

function persist() {
  if (storePath) writeFileSync(storePath, JSON.stringify(sessions));
}
function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
function update(sessionId, payload) {
  send({ method: "session/update", params: { sessionId, update: payload } });
}
function chunk(kind, messageId, text) {
  const payload = { sessionUpdate: kind, content: { type: "text", text } };
  if (withIds && messageId) payload.messageId = messageId;
  return payload;
}
function requestClient(method, params, cancelAfter) {
  const id = nextId++;
  send({ id, method, params });
  if (cancelAfter) setTimeout(() => send({ method: "$/cancel_request", params: { requestId: id } }), cancelAfter);
  return new Promise((resolve) => pendingClientRequests.set(id, resolve));
}
function dynamicModelOptions(resumed = false) {
  if (resumed && process.env.FAKE_ACP_RESUMED_MODELS) return JSON.parse(process.env.FAKE_ACP_RESUMED_MODELS);
  if (process.env.FAKE_ACP_CLAUDE_SETTINGS_MODELS === "1" && claudeDir) {
    const settingsPath = join(claudeDir, "settings.json");
    let env = {};
    if (existsSync(settingsPath)) {
      try {
        env = JSON.parse(readFileSync(settingsPath, "utf8")).env ?? {};
      } catch {}
    }
    const sonnetName = env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME || "Sonnet 5.5";
    const options = [
      { value: "default", name: "Default (recommended)", description: "Opus 5.5" },
      { value: "opus", name: "Opus 5.5" },
      { value: "sonnet", name: sonnetName },
    ];
    if (env.ANTHROPIC_MODEL && !options.some((entry) => entry.value === env.ANTHROPIC_MODEL)) {
      options.push({ value: env.ANTHROPIC_MODEL, name: env.ANTHROPIC_MODEL });
    }
    return options;
  }
  return [
    { value: "fast", name: "Fast" },
    { value: "smart", name: "Smart" },
  ];
}
function config(session, resumed = false) {
  const options = dynamicModelOptions(resumed);
  const currentValue = options.some((entry) => entry.value === session.model) ? session.model : options[0].value;
  return {
    modes: {
      currentModeId: session.mode,
      availableModes: modeIds.map((id) => ({ id, name: { default: "Default", plan: "Plan", yolo: "YOLO" }[id] ?? id })),
    },
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue,
        options,
      },
    ],
  };
}
function requireSession(params) {
  const session = sessions[params.sessionId];
  if (!session) throw { code: -32002, message: `session not found: ${params.sessionId}` };
  return session;
}
function requireOpenArgs(params) {
  if (process.env.FAKE_ACP_EXPECT_QUESTIONS === "1" && params._meta?.askUserQuestion !== true) throw { code: -32602, message: "missing askUserQuestion capability" };
  if (process.env.FAKE_ACP_EXPECT_RAW_GOAL === "1" && !params._meta?.claudeCode?.emitRawSDKMessages?.some((filter) => filter.type === "active_goal")) throw { code: -32602, message: "missing Goal SDK filter" };
  if (!Array.isArray(params.mcpServers)) throw { code: -32602, message: "Invalid params: mcpServers is required" };
  if (typeof params.cwd !== "string") throw { code: -32602, message: "Invalid params: cwd is required" };
}

async function runPrompt(sessionId, text) {
  const session = sessions[sessionId];
  const turn = { cancelled: false, handedOff: false };
  running.set(sessionId, turn);
  session.history.push({ role: "user", id: randomUUID(), text });
  if (!session.title) session.title = text.slice(0, 40);
  if (claudeDir) appendTranscript(sessionId, session.cwd, { type: "user", uuid: randomUUID(), message: { role: "user", content: text } });
  if (process.env.FAKE_ACP_FAIL_AUTH === "1") {
    running.delete(sessionId);
    throw { code: -32000, message: "Authentication required: please run /login" };
  }
  if (text === "RAW_GOAL") {
    send({ jsonrpc: "2.0", method: "_claude/sdkMessage", params: { sessionId, message: { type: "active_goal", value: { condition: "完整验证", iterations: 2, last_reason: "还在运行" } } } });
  }
  if (text.startsWith("CURSOR_QUESTION") || text.startsWith("GROK_QUESTION") || text.startsWith("GROK_FORM")) {
    const toolCallId = `question-${sessionId}`;
    if (!text.includes("UNSCOPED")) update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: "Question", kind: "other", status: "in_progress" });
    const cursor = text.startsWith("CURSOR");
    const form = text.startsWith("GROK_FORM");
    const method = cursor ? text.includes("PREFIXED") ? "_cursor/ask_question" : "cursor/ask_question" : form ? "_x.ai/mcp/elicit" : "_x.ai/ask_user_question";
    const params = cursor ? {
      toolCallId, title: "Choose", questions: [
        { id: "db", prompt: "Database?", options: [{ id: "pg", label: "Postgres" }, { id: "lite", label: "SQLite" }] },
        { id: "checks", prompt: "Checks?", allowMultiple: true, options: [{ id: "unit", label: "Unit tests" }, { id: "types", label: "Typecheck" }] },
      ],
    } : form ? {
      sessionId, toolCallId, mode: "form", serverName: "test", message: "Settings?", requestedSchema: { type: "object", properties: { enabled: { type: "boolean" } } },
    } : {
      sessionId, toolCallId, mode: "default", questions: [
        { question: "Database?", options: [{ label: "Postgres", description: "Default", preview: "Plan preview" }, { label: "SQLite", description: "Local" }] },
        { question: "Checks?", multiSelect: true, options: [{ label: "lint, strict", description: "Lint" }, { label: "tests", description: "Tests" }] },
      ],
    };
    const outcome = await requestClient(method, params, text.includes("CANCEL_REVERSE") ? 250 : undefined);
    if (text.includes("CANCEL_REVERSE")) await sleep(200);
    update(sessionId, chunk("agent_message_chunk", `reply-${++messageCounter}`, `question-result: ${JSON.stringify(outcome)}`));
    running.delete(sessionId);
    return "end_turn";
  }
  if (text.includes("ASK")) {
    // Like Claude's adapter presents AskUserQuestion: a form, each question with a field for an answer of the user's own.
    const option = (label, description) => ({ const: label, title: label, ...(description ? { description } : {}) });
    const outcome = await requestClient("elicitation/create", {
      mode: "form",
      sessionId,
      toolCallId: "toolu_ask",
      message: "Please answer the following questions.",
      requestedSchema: {
        type: "object",
        properties: {
          question_0: { type: "string", title: "Database", description: "Which database should it use?", oneOf: [option("Postgres", "Good default"), option("SQLite")] },
          question_0_custom: { type: "string", title: "Other" },
          question_1: { type: "array", title: "Checks", description: "Which checks should run?", items: { anyOf: [option("lint"), option("tests"), option("types")] } },
          question_1_custom: { type: "string", title: "Other" },
        },
      },
    });
    const messageId = `msg_${++messageCounter}`;
    update(sessionId, chunk("agent_message_chunk", messageId, `asked: ${JSON.stringify(outcome)}`));
    session.history.push({ role: "agent", id: messageId, text: `asked: ${JSON.stringify(outcome)}` });
    if (outcome?.action === "cancel") {
      running.delete(sessionId);
      return "cancelled";
    }
    running.delete(sessionId);
    return "end_turn";
  }
  if (text.includes("BADPERM")) {
    // No option LinkShell can show: the client must still answer.
    const answer = await requestClient("session/request_permission", { sessionId, toolCall: { toolCallId: "toolu_bad", title: "Odd", kind: "execute" }, options: [{ optionId: "x", name: "X", kind: "weird" }] });
    update(sessionId, chunk("agent_message_chunk", `msg_${++messageCounter}`, `perm: ${answer?.outcome?.outcome} `));
  }
  if (text.includes("UNKNOWN_KINDS")) {
    for (const round of [1, 2]) {
      update(sessionId, { sessionUpdate: "brand_new_kind", round });
      send({ method: "vendor/progress", params: { sessionId, round } });
    }
    const answer = await requestClient("vendor/create_plan", { sessionId });
    update(sessionId, chunk("agent_message_chunk", `msg_${++messageCounter}`, `refused: ${answer?.rpcError?.code} `));
  }
  if (text.includes("MODE_UPDATE")) update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[MODE_UPDATE] plan" } });
  if (text.includes("XAI_UPDATES")) {
    send({ method: "_x.ai/session/update", params: { sessionId, update: { sessionUpdate: "retry_state", attempt: 1 } } });
    send({ method: "_x.ai/session/update", params: { sessionId, update: { sessionUpdate: "retry_state", attempt: 2 } } });
    send({ method: "_x.ai/session/update", params: { sessionId, update: { sessionUpdate: "turn_completed", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60 } } } });
  }
  if (text.includes("RUN")) {
    const toolCallId = `toolu_${++messageCounter}`;
    update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: "Run echo hi", kind: "execute", status: "pending", rawInput: { command: "echo hi" } });
    const answer = yolo.has(sessionId) ? { outcome: { outcome: "selected", optionId: "allow-unasked" } } : await requestClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId, title: "Run echo hi", kind: "execute", rawInput: { command: "echo hi" } },
      options: [
        { optionId: "allow-once", name: "Yes", kind: "allow_once" },
        { optionId: "allow-always", name: "Yes, always", kind: "allow_always" },
        { optionId: "reject", name: "No", kind: "reject_once" },
      ],
    });
    if (process.env.FAKE_ACP_PERMISSION_LOG) appendFileSync(process.env.FAKE_ACP_PERMISSION_LOG, `${answer?.outcome?.optionId ?? answer?.outcome?.outcome}\n`);
    const allowed = answer?.outcome?.outcome === "selected" && answer.outcome.optionId.startsWith("allow");
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: allowed ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: allowed ? "hi" : "denied" } }],
    });
    session.history.push({ role: "tool", id: toolCallId, text: allowed ? "hi" : "denied", ok: allowed });
    if (turn.cancelled) {
      running.delete(sessionId);
      return "cancelled";
    }
  }
  const messageId = claudeDir ? `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}` : `msg_${++messageCounter}`;
  update(sessionId, chunk("agent_thought_chunk", messageId, "thinking"));
  const slow = text.includes("SLOW");
  // A call the cancel interrupts: the agent never says how it ended.
  if (text.includes("SLOWTOOL")) update(sessionId, { sessionUpdate: "tool_call", toolCallId: "slow-tool", title: "Long build", kind: "execute", status: "in_progress" });
  const parts = slow ? Array.from({ length: 30 }, (_, i) => `s${i} `) : ["echo: ", text];
  let said = "";
  for (const part of parts) {
    if (turn.cancelled || turn.handedOff) break;
    await sleep(slow ? 30 : 1);
    if (turn.cancelled || turn.handedOff) break;
    said += part;
    update(sessionId, chunk("agent_message_chunk", messageId, part));
  }
  session.history.push({ role: "agent", id: messageId, text: said });
  if (claudeDir) {
    appendTranscript(sessionId, session.cwd, { type: "assistant", uuid: randomUUID(), message: { id: messageId, role: "assistant", content: [{ type: "thinking", thinking: "thinking" }], stop_reason: null } });
    appendTranscript(sessionId, session.cwd, { type: "assistant", uuid: randomUUID(), message: { id: messageId, role: "assistant", content: [{ type: "text", text: said }], stop_reason: "end_turn" } });
  }
  session.updatedAt = new Date().toISOString();
  persist();
  if (running.get(sessionId) === turn) running.delete(sessionId);
  return turn.cancelled ? "cancelled" : "end_turn";
}

const handlers = {
  initialize: async (params) => {
    if (params.clientCapabilities?._meta?.jetbrains?.air) throw { code: -32602, message: "AIR would break native sub-agent metadata" };
    if (process.env.FAKE_ACP_INIT_DELAY) await sleep(Number(process.env.FAKE_ACP_INIT_DELAY));
    initialized = true;
    return ({
    protocolVersion: process.env.FAKE_ACP_PROTOCOL_VERSION === "missing" ? undefined : Number(process.env.FAKE_ACP_PROTOCOL_VERSION ?? 1),
    agentCapabilities: {
      loadSession: process.env.FAKE_ACP_RESUME_ONLY !== "1",
      promptCapabilities: { image: true, embeddedContext: true },
      sessionCapabilities: {
        list: {},
        resume: {},
        close: {},
        delete: {},
        ...(process.env.FAKE_ACP_FORK === "1" ? { fork: {} } : {}),
        ...(process.env.FAKE_ACP_SESSION_OPTIONS === "1" ? { options: {} } : {}),
      },
      _meta: steering ? { claudeCode: { promptQueueing: true } } : {},
    },
    agentInfo: { name: "fake-acp", version: "1.2.3" },
    // The last is ACP's terminal sign-in: this command, run with `login` after its arguments.
    authMethods: process.env.FAKE_ACP_AUTH_METHODS ? JSON.parse(process.env.FAKE_ACP_AUTH_METHODS) : [
      ...(process.env.FAKE_ACP_CACHED_AUTH === "1" ? [{ id: "cached_token", name: "Cached login" }] : []),
      { id: "interactive", name: "Browser login" },
      { id: "terminal", name: "Terminal login", type: "terminal", args: ["login"] },
    ],
    ...(process.env.FAKE_ACP_INIT_META ? { _meta: JSON.parse(process.env.FAKE_ACP_INIT_META) } : {}),
  }); },
  authenticate: async (params) => {
    if (process.env.FAKE_ACP_AUTH_LOG) appendFileSync(process.env.FAKE_ACP_AUTH_LOG, `${params.methodId}\n`);
    if (params.methodId !== "cached_token") throw { code: -32602, message: "Interactive login must not be started" };
    await sleep(30);
    if (process.env.FAKE_ACP_SIGNED_OUT === "1") throw { code: -32000, message: "Authentication required" };
    authenticated = true;
    return {};
  },
  "session/options": (params) => {
    if (process.env.FAKE_ACP_SESSION_OPTIONS !== "1") throw { code: -32601, message: "Method not found: session/options" };
    if (typeof params.cwd !== "string") throw { code: -32602, message: "Invalid params: cwd is required" };
    const options = dynamicModelOptions(false);
    const defaultModel = process.env.FAKE_ACP_CLAUDE_SETTINGS_MODELS === "1" ? options.at(-1)?.value ?? "default" : "fast";
    return config({ mode: modeIds[0], model: defaultModel });
  },
  "session/new": (params) => {
    requireOpenArgs(params);
    requireAuth();
    const sessionId = randomUUID();
    sessions[sessionId] = { cwd: params.cwd, title: null, updatedAt: new Date().toISOString(), mode: modeIds[0], model: "fast", history: [] };
    loaded.add(sessionId);
    persist();
    opened("session/new", { ...params, sessionId });
    return { sessionId, ...config(sessions[sessionId]) };
  },
  "session/fork": (params) => {
    const original = requireSession(params);
    const sessionId = randomUUID();
    sessions[sessionId] = { ...original, cwd: params.cwd, history: [...original.history], updatedAt: new Date().toISOString() };
    persist();
    return { sessionId, ...config(sessions[sessionId]) };
  },
  "session/list": (params) => claudeDir ? { sessions: claudeSessions(params?.cwd), nextCursor: null } : ({
    sessions: Object.entries(sessions)
      .filter(([, s]) => s.history.length > 0)
      .sort(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt))
      .map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: s.title, updatedAt: s.updatedAt })),
    nextCursor: null,
  }),
  "session/load": async (params) => {
    requireOpenArgs(params);
    requireAuth();
    const session = requireSession(params);
    opened("session/load", params);
    for (const entry of session.history) {
      if (entry.role === "user") update(params.sessionId, { ...chunk("user_message_chunk", entry.id, entry.text) });
      else if (entry.role === "agent") update(params.sessionId, chunk("agent_message_chunk", entry.id, entry.text));
      else if (entry.role === "tool") {
        update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: entry.id, title: "Run echo hi", kind: "execute", status: entry.ok ? "completed" : "failed" });
      }
    }
    loaded.add(params.sessionId);
    return config(session, true);
  },
  "session/resume": (params) => {
    requireOpenArgs(params);
    requireAuth();
    if (process.env.FAKE_ACP_RESUME_LOG) appendFileSync(process.env.FAKE_ACP_RESUME_LOG, `${JSON.stringify(params._meta?.claudeCode?.options?.env ?? null)}\n`);
    if (claudeDir) {
      if (process.env.FAKE_ACP_CLAUDE_RESUME_LOG) appendFileSync(process.env.FAKE_ACP_CLAUDE_RESUME_LOG, `${JSON.stringify({ sessionId: params.sessionId, cwd: params.cwd, meta: params._meta ?? null })}\n`);
      if (!existsSync(transcriptPath(params.sessionId, params.cwd) ?? "")) throw { code: -32002, message: `No conversation found with session ID: ${params.sessionId}` };
      sessions[params.sessionId] ??= { cwd: params.cwd, title: null, updatedAt: new Date().toISOString(), mode: "default", model: "fast", history: [] };
    }
    loaded.add(params.sessionId);
    opened("session/resume", params);
    return config(requireSession(params), true);
  },
  "session/delete": (params) => {
    requireSession(params);
    delete sessions[params.sessionId];
    loaded.delete(params.sessionId);
    persist();
    return {};
  },
  "session/close": (params) => {
    loaded.delete(params.sessionId);
    return {};
  },
  "session/prompt": async (params) => {
    requireSession(params);
    if (!loaded.has(params.sessionId)) throw { code: -32002, message: "session not loaded" };
    const text = params.prompt.filter((p) => p.type === "text").map((p) => p.text).join(" ");
    const current = running.get(params.sessionId);
    if (current) {
      if (!steering) throw { code: -32000, message: "a turn is already running" };
      current.handedOff = true;
    }
    const stopReason = await runPrompt(params.sessionId, text);
    return { stopReason, ...(process.env.FAKE_ACP_META_USAGE ? { _meta: { usage: JSON.parse(process.env.FAKE_ACP_META_USAGE) } } : {}) };
  },
  // Grok's /btw: answered at once, from the session, without entering it.
  "_x.ai/btw": (params) => {
    if (!sessions[params.sessionId]) throw { code: -32602, message: "unknown session" };
    return { result: { answer: `btw: ${params.question}` } };
  },
  "session/set_mode": (params) => {
    const mode = params.modeId === "yolo" ? process.env.FAKE_ACP_MODE_FALLBACK ?? params.modeId : params.modeId;
    requireSession(params).mode = mode;
    persist();
    if (process.env.FAKE_ACP_MODE_NOTIFICATION !== "0") update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: mode });
    return {};
  },
  "session/set_config_option": (params) => {
    const session = requireSession(params);
    if (params.configId === "model") session.model = params.value;
    persist();
    return { configOptions: config(session).configOptions };
  },
};

let buffer = "";
process.stdin.on("data", (data) => {
  buffer += data.toString();
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method && process.env.FAKE_ACP_CALL_LOG) appendFileSync(process.env.FAKE_ACP_CALL_LOG, `${message.method}\n`);
    if (message.method === undefined && message.id !== undefined) {
      pendingClientRequests.get(message.id)?.(message.error ? { rpcError: message.error } : message.result);
      pendingClientRequests.delete(message.id);
      continue;
    }
    if (message.method === "session/cancel") {
      const turn = running.get(message.params?.sessionId);
      if (turn) turn.cancelled = true;
      // Pending permission prompts resolve as cancelled on the client side.
      continue;
    }
    if (message.id === undefined) continue;
    const handler = handlers[message.method];
    Promise.resolve()
      .then(() => {
        if (process.env.FAKE_ACP_INIT_DELAY && message.method !== "initialize" && !initialized) throw { code: -32600, message: "request before initialize completed" };
        if (!handler || missingMethods.has(message.method)) throw { code: -32601, message: `Method not found: ${message.method}` };
        return handler(message.params ?? {});
      })
      .then(
        (result) => send({ id: message.id, result }),
        (error) => send({ id: message.id, error: { code: error.code ?? -32603, message: error.message ?? String(error) } }),
      );
  }
});
process.stdin.on("end", () => process.exit(0));
