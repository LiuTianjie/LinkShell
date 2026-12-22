import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BackgroundTask, SessionUpdate, ToolDetail } from "@linkshell/wire";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { unheldThreads } from "../src/drivers/codex/holders.js";
import { mapNotification, threadToHistory, type CodexThread, type CodexThreadState } from "../src/drivers/codex/mapper.js";
import { applyOverrides, pendingOverrides, type CodexOverrides } from "../src/drivers/codex/settings.js";
import type { DriverHost, HistoryItem } from "../src/drivers/types.js";

// Codex session state as the host reports it: what is running, what ended and how, after the
// app-server goes away, after a host restart, when a holder dies, for sub-agents, for settings.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "ls-codex-status-")); dirs.push(dir); return dir; };

type Sent = { nativeId: string; update: SessionUpdate; itemId?: string };

function harness(options: { tasks?: BackgroundTask[]; open?: string[]; logged?: Set<string>; env?: NodeJS.ProcessEnv; openFiles?: (paths: string[]) => Promise<Set<string> | undefined> } = {}) {
  const sent: Sent[] = [];
  const detached: string[] = [];
  const memory = new Map<string, Map<string, string>>();
  const host = {
    update: (_agent: string, nativeId: string, update: SessionUpdate, itemId?: string) => { sent.push({ nativeId, update, itemId }); },
    log: () => {},
    tasks: () => options.tasks ?? [],
    state: (_agent: string, nativeId: string) => {
      const store = memory.get(nativeId) ?? memory.set(nativeId, new Map()).get(nativeId)!;
      return { get: (key: string) => store.get(key), set: (key: string, value: string) => { store.set(key, value); } };
    },
    detached: (_agent: string, nativeId: string) => { detached.push(nativeId); },
    sessionSeen: () => {},
    queue: () => {},
    follow: () => Promise.resolve(),
    openToolCalls: () => options.open ?? [],
    itemLogged: (_agent: string, _nativeId: string, itemId: string) => options.logged?.has(itemId) ?? false,
  } as unknown as DriverHost;
  const driver = new CodexDriver({
    socketPath: join(tmpdir(), "unused-codex.sock"), sharedSocketPath: false, desktopBusPath: false, hostVersion: "test",
    restartDelayMs: 3_600_000, env: options.env ?? { CODEX_HOME: join(tmpdir(), "no-codex-home-here") }, openFiles: options.openFiles,
  });
  const requests: { method: string; params: unknown }[] = [];
  const internal = driver as unknown as {
    host: DriverHost;
    server: { request: (method: string, params: unknown) => Promise<unknown>; stop: () => Promise<void> };
    attached: Set<string>;
    watching: Set<string>;
    threads: Map<string, CodexThreadState>;
    children: Map<string, { threadId: string; toolCallId: string }>;
    spawnDetails: Map<string, Extract<ToolDetail, { type: "subagent" }>>;
    settings: Map<string, Record<string, unknown>>;
    overrides: Map<string, CodexOverrides>;
    observed: Map<string, unknown>;
    restartTimer?: ReturnType<typeof setTimeout>;
    subscribe: (threadId: string) => Promise<{ thread: CodexThread; underWay: Record<string, unknown>[] }>;
    onNotification: (method: string, params: unknown, from: "own" | "shared") => void;
    onDown: (reason: string) => void;
    release: (threadId: string) => Promise<void>;
    readHeldSettings: (threadId: string, thread: CodexThread) => void;
    reconcileOwnThreadsAfterReconnect: () => Promise<void>;
    refresh: (threadId: string) => Promise<void>;
  };
  internal.host = host;
  internal.server = {
    request: async (method, params) => {
      requests.push({ method, params });
      if (method === "turn/start") return { turn: { id: "turn-new" } };
      if (method === "model/list") return { data: [{ id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }] };
      return { data: [] };
    },
    stop: async () => {},
  };
  return { driver, internal, sent, detached, memory, requests };
}

const updatesOf = (sent: Sent[], nativeId = "t1") => sent.filter((entry) => entry.nativeId === nativeId).map((entry) => entry.update);
const statuses = (updates: SessionUpdate[]) => updates.flatMap((update) =>
  update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ? [[update.toolCallId, update.status, update.parentToolCallId]] : []);

describe("Codex app-server gone", () => {
  it("ends what its turns had open once: tools failed (background terminals left), sub-agents failed, before the turn's end", () => {
    const running: BackgroundTask = { id: "cmd-bg", kind: "shell", toolCallId: "cmd-bg", title: "npm run dev", state: "running", startedAt: 1, output: true, canStop: true };
    const { internal, sent, memory } = harness({ tasks: [running] });
    internal.attached.add("t1");
    internal.threads.set("t1", { activeTurnId: "turn-1", openTools: new Map([["mcp-1", "mcpToolCall"], ["cmd-fg", "commandExecution"], ["cmd-bg", "commandExecution"]]) });
    internal.children.set("child", { threadId: "t1", toolCallId: "spawn-1" });
    internal.threads.set("child", { activeTurnId: "child-turn", openTools: new Map([["c-mcp", "mcpToolCall"]]) });
    internal.spawnDetails.set("spawn-1", { type: "subagent", action: "spawn", task: "look around", state: "running", nativeSessionId: "child", canCancel: true });
    memory.set("t1", new Map([["subagent:spawn-1", "child"]]));

    internal.onDown("codex app-server exited");
    clearTimeout(internal.restartTimer);

    const updates = updatesOf(sent);
    expect(statuses(updates)).toEqual([
      ["c-mcp", "failed", "spawn-1"],
      ["spawn-1", undefined, undefined],
      ["mcp-1", "failed", undefined],
      ["cmd-fg", "failed", undefined],
    ]);
    expect(updates).toContainEqual({ sessionUpdate: "ls_turn", state: "ended", turnId: "child-turn", stopReason: "error", parentToolCallId: "spawn-1" });
    const spawn = updates.find((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "spawn-1");
    expect(spawn).toMatchObject({ detail: { type: "subagent", action: "spawn", task: "look around", state: "failed", canCancel: false } });
    expect(memory.get("t1")!.get("subagent:spawn-1")).toBe("");
    // The tools end before the turn does: a client settles what is still running at the turn's end.
    const turnEnd = updates.findIndex((update) => update.sessionUpdate === "ls_turn" && update.turnId === "turn-1");
    expect(turnEnd).toBeGreaterThan(updates.findIndex((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "cmd-fg"));
    expect(updates[turnEnd]).toMatchObject({ state: "ended", stopReason: "error" });
    // The thread's state went with the server: a second loss reports nothing again.
    sent.length = 0;
    internal.attached.add("t1");
    internal.onDown("codex app-server exited");
    clearTimeout(internal.restartTimer);
    expect(statuses(updatesOf(sent))).toEqual([]);
  });

  it("read back from the new server, a tool of the cut-off turn is failed, never running again", () => {
    const thread: CodexThread = { id: "t1", cwd: "/w", createdAt: 1, updatedAt: 2, turns: [{ id: "turn-1", status: "interrupted", completedAt: null, startedAt: 10, items: [
      { type: "mcpToolCall", id: "mcp-1", server: "figma", tool: "get_file", status: "inProgress", arguments: {} },
    ] }] };
    const joined = threadToHistory(thread, undefined, true).flatMap((item) => item.updates);
    expect(statuses(joined).at(-1)).toEqual(["mcp-1", "failed", undefined]);
    // Read from disk while another process may still run it, it is left out (it may be running there).
    expect(threadToHistory(thread)).toEqual([]);
  });
});

describe("Codex threads re-read after a host restart", () => {
  const cutOff: CodexThread = { id: "t1", cwd: "/w", createdAt: 1, updatedAt: 2, status: { type: "idle" }, turns: [
    { id: "turn-0", status: "completed", startedAt: 5, completedAt: 6, items: [
      { type: "commandExecution", id: "done-1", command: "ls", status: "completed", aggregatedOutput: "", exitCode: 0 },
    ] },
    { id: "turn-1", status: "interrupted", startedAt: 10, completedAt: null, items: [
      { type: "mcpToolCall", id: "mcp-1", server: "figma", tool: "get_file", status: "inProgress", arguments: {} },
      { type: "agentMessage", id: "ask-1", text: "Which one?", delivery: "async", questions: [{ title: "Which one?", options: ["A", "B"] }] },
    ] },
  ] };

  it("closes what the log still has open, and does not announce the dead turn's questions again", async () => {
    const { driver, internal, sent } = harness({ open: ["mcp-1", "done-1"] });
    internal.subscribe = async () => ({ thread: cutOff, underWay: [] });
    const history = await driver.attach("t1");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const updates = updatesOf(sent);
    expect(updates).toContainEqual({ sessionUpdate: "tool_call_update", toolCallId: "mcp-1", status: "failed" });
    expect(updates).toContainEqual({ sessionUpdate: "tool_call_update", toolCallId: "done-1", status: "completed" });
    expect(updates).toContainEqual({ sessionUpdate: "ls_async_questions", questions: [] });
    expect(updates.some((update) => update.sessionUpdate === "ls_turn" && update.state === "started")).toBe(false);
    expect(statuses(history.flatMap((item: HistoryItem) => item.updates)).filter(([id]) => id === "mcp-1").at(-1)).toEqual(["mcp-1", "failed", undefined]);
    await driver.detach("t1");
  });
});

describe("Codex threads whose holder died mid-turn", () => {
  const line = (type: string, payload: unknown) => JSON.stringify({ type, payload });
  const rollout = (home: string) => {
    const path = join(home, "rollout.jsonl");
    writeFileSync(path, [line("event_msg", { type: "task_started", turn_id: "turn-1" }), ""].join("\n"));
    return path;
  };

  it("tells a thread with no writer from one still held, and concludes nothing without Codex's writer locks", async () => {
    const home = tmp();
    expect(await unheldThreads(home, ["a"], async () => new Set())).toEqual(new Set());
    mkdirSync(join(home, "thread-writer-locks"));
    writeFileSync(join(home, "thread-writer-locks", "held.lock"), "");
    writeFileSync(join(home, "thread-writer-locks", "dead.lock"), "");
    const open = async (paths: string[]) => new Set(paths.filter((path) => path.endsWith("held.lock")));
    expect(await unheldThreads(home, ["held", "dead", "gone"], open)).toEqual(new Set(["dead", "gone"]));
    // Can't tell who has the file open: only a missing lock says anything.
    expect(await unheldThreads(home, ["held", "dead", "gone"], async () => undefined)).toEqual(new Set(["gone"]));
  });

  it("lists the session as idle, without its questions, once no process holds it", async () => {
    const home = tmp();
    mkdirSync(join(home, "thread-writer-locks"));
    const lock = join(home, "thread-writer-locks", "desk.lock");
    writeFileSync(lock, "");
    const path = rollout(home);
    let holders = new Set<string>([lock]);
    const { driver, internal } = harness({ env: { CODEX_HOME: home }, openFiles: async (paths) => new Set(paths.filter((entry) => [...holders].some((held) => entry.endsWith(held.split("/").pop()!)))) });
    internal.server.request = async () => ({ data: [{ id: "desk", cwd: "/w", path, createdAt: 1, updatedAt: 2, status: { type: "notLoaded" } }] });
    expect((await driver.listSessions(10))[0]).toMatchObject({ state: "running" });
    holders = new Set();
    expect((await driver.listSessions(10))[0]).toMatchObject({ state: "idle", asyncQuestions: [] });
    // It stays so until something writes to the thread again.
    expect((await driver.listSessions(10))[0]).toMatchObject({ state: "idle" });
  });

  it("settles a session read from disk that no device has open", async () => {
    const home = tmp();
    mkdirSync(join(home, "thread-writer-locks"));
    const path = rollout(home);
    const { internal, sent } = harness({ env: { CODEX_HOME: home }, openFiles: async () => new Set() });
    const stat = statSync(path);
    const timer = setInterval(() => {}, 1_000_000);
    internal.attached.add("held");
    internal.observed.set("held", { path, stamp: `${stat.mtimeMs}:${stat.size}`, seen: new Set(), running: true, turnId: "turn-1", timer });
    try {
      await internal.refresh("held");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(updatesOf(sent, "held")).toContainEqual({ sessionUpdate: "ls_status", state: "idle" });
      expect(updatesOf(sent, "held")).toContainEqual({ sessionUpdate: "ls_async_questions", questions: [] });
    } finally {
      clearInterval(timer);
    }
  });
});

describe("Codex sub-agents", () => {
  const spawn = (status: string, receivers: string[]) => ({ type: "collabAgentToolCall", id: "spawn-1", tool: "spawnAgent", status, senderThreadId: "p", receiverThreadIds: receivers, prompt: "look around", model: null, agentsStates: {} });

  it("a turn the child started before the spawn said its thread still shows on the card, and its end too", () => {
    const { internal, sent } = harness();
    internal.attached.add("p");
    internal.onNotification("item/started", { threadId: "p", turnId: "pt", item: spawn("inProgress", []) }, "own");
    internal.onNotification("thread/started", { thread: { id: "c", parentThreadId: "p", cwd: "/w", createdAt: 1, updatedAt: 1 } }, "own");
    internal.onNotification("turn/started", { threadId: "c", turn: { id: "ct", items: [], status: "inProgress" } }, "own");
    internal.onNotification("item/completed", { threadId: "p", turnId: "pt", item: spawn("completed", ["c"]) }, "own");
    const details = () => updatesOf(sent, "p").flatMap((update) =>
      update.sessionUpdate === "tool_call_update" && update.toolCallId === "spawn-1" && update.detail?.type === "subagent" ? [update.detail.state] : []);
    expect(details()).toEqual(["running"]);
    expect(updatesOf(sent, "p")).toContainEqual({ sessionUpdate: "ls_turn", state: "started", turnId: "ct", parentToolCallId: "spawn-1" });
    internal.onNotification("turn/completed", { threadId: "c", turn: { id: "ct", items: [], status: "completed" } }, "own");
    expect(details()).toEqual(["running", "completed"]);
  });

  it("keeps the parent joined while a child still works, so the child's end is heard", async () => {
    const { internal, detached } = harness();
    internal.attached.add("p");
    internal.threads.set("p", {});
    internal.children.set("c", { threadId: "p", toolCallId: "spawn-1" });
    internal.threads.set("c", { activeTurnId: "ct" });
    await internal.release("p");
    expect(detached).toEqual([]);
    expect(internal.attached.has("p")).toBe(true);
    internal.threads.set("c", {});
    await internal.release("p");
    expect(detached).toEqual(["p"]);
  });
});

describe("Codex settings a device chose", () => {
  it("are spent by the next turn: started here they become the thread's, started elsewhere they give way", () => {
    expect(pendingOverrides({ model: "a", chosenAt: 5_000 }, 4)).toEqual({ model: "a", chosenAt: 5_000 });
    expect(pendingOverrides({ model: "a", chosenAt: 5_000 }, 6)).toEqual({});
    // What an older host kept was sent with every turn it started.
    expect(pendingOverrides({ model: "a" }, 1)).toEqual({});
    expect(pendingOverrides({ model: "a" }, undefined)).toEqual({ model: "a" });
    expect(applyOverrides({ model: "a", effort: "low" }, { model: "b", permissions: "full-access", plan: true })).toMatchObject({
      model: "b", effort: "low", approvalPolicy: "never", sandbox: { type: "dangerFullAccess" }, plan: true,
    });
  });

  it("after the phone's turn, the Desktop app's later change is what shows", async () => {
    const { driver, internal, requests } = harness();
    internal.attached.add("t1");
    internal.threads.set("t1", {});
    internal.settings.set("t1", { model: "gpt-5.4", effort: "medium" });
    internal.overrides.set("t1", { model: "gpt-5.4", effort: "high", chosenAt: Date.now() });
    await driver.prompt("t1", [{ type: "text", text: "go" }], "c1");
    expect(requests.find((request) => request.method === "turn/start")?.params).toMatchObject({ effort: "high" });
    expect(internal.overrides.get("t1")).toEqual({});
    expect(internal.settings.get("t1")).toMatchObject({ effort: "high" });
    // The Desktop app holds the thread now and ran a turn with another effort.
    internal.overrides.set("t1", { effort: "xhigh", chosenAt: 1_000 });
    internal.readHeldSettings("t1", { id: "t1", cwd: "/w", createdAt: 1, updatedAt: 2, model: "gpt-5.4", turns: [{ id: "d1", items: [], status: "completed", startedAt: 2 }] });
    expect(internal.overrides.get("t1")).toEqual({});
  });
});

describe("Codex history reported again after a reconnect", () => {
  it("reports only items the log doesn't have, each marked once", async () => {
    const thread: CodexThread = { id: "t1", cwd: "/w", createdAt: 1, updatedAt: 2, status: { type: "idle" }, turns: [{ id: "turn-1", status: "completed", startedAt: 1, completedAt: 2, items: [
      { type: "agentMessage", id: "a-1", text: "said before the drop" },
      { type: "agentMessage", id: "a-2", text: "said during the drop" },
    ] }] };
    const { internal, sent } = harness({ logged: new Set(["a-1"]) });
    internal.attached.add("t1");
    internal.subscribe = async () => ({ thread, underWay: [] });
    await internal.reconcileOwnThreadsAfterReconnect();
    const chunks = sent.filter((entry) => entry.update.sessionUpdate === "agent_message_chunk");
    expect(chunks.map((entry) => (entry.update as { messageId: string }).messageId)).toEqual(["a-2"]);
    expect(sent.filter((entry) => entry.itemId).map((entry) => [entry.itemId, entry.update.sessionUpdate])).toEqual([["a-2", "ls_message_done"]]);
  });
});

describe("Codex turn and item states", () => {
  const map = () => {
    const states = new Map<string, CodexThreadState>();
    const stateOf = (id: string) => states.get(id) ?? states.set(id, {}).get(id)!;
    return (method: string, params: unknown) => mapNotification(method, params, stateOf).map((entry) => entry.update);
  };

  it("shows a compaction running until it completes, and fails it if its turn is interrupted", () => {
    const send = map();
    send("turn/started", { threadId: "t", turn: { id: "u", items: [], status: "inProgress" } });
    expect(send("item/started", { threadId: "t", item: { type: "contextCompaction", id: "cc" } })).toMatchObject([{ sessionUpdate: "tool_call", toolCallId: "cc", status: "in_progress" }]);
    expect(send("item/completed", { threadId: "t", item: { type: "contextCompaction", id: "cc" } })).toMatchObject([{ sessionUpdate: "tool_call_update", toolCallId: "cc", status: "completed" }]);
    send("item/started", { threadId: "t", item: { type: "contextCompaction", id: "cc2" } });
    expect(statuses(send("turn/completed", { threadId: "t", turn: { id: "u", items: [], status: "interrupted" } }))).toEqual([["cc2", "failed", undefined]]);
  });

  it("maps an interrupted sub-agent call and an item left in progress by an ended turn to failed", () => {
    const send = map();
    send("turn/started", { threadId: "t", turn: { id: "u", items: [], status: "inProgress" } });
    send("item/started", { threadId: "t", item: { type: "collabAgentToolCall", id: "w", tool: "wait", status: "inProgress", receiverThreadIds: [] } });
    expect(statuses(send("item/completed", { threadId: "t", item: { type: "collabAgentToolCall", id: "w", tool: "wait", status: "interrupted", receiverThreadIds: [] } }))).toEqual([["w", "failed", undefined]]);
    const history = threadToHistory({ id: "t", cwd: "/w", createdAt: 1, updatedAt: 2, turns: [
      { id: "u", status: "completed", startedAt: 1, completedAt: 2, items: [{ type: "dynamicToolCall", id: "d", tool: "x", status: "inProgress", arguments: {} }] },
      { id: "v", status: "inProgress", startedAt: 3, items: [{ type: "dynamicToolCall", id: "e", tool: "x", status: "inProgress", arguments: {} }] },
    ] }, undefined, true);
    expect(statuses(history.flatMap((item) => item.updates))).toEqual([["d", "in_progress", undefined], ["d", "failed", undefined]]);
  });
});

describe("Codex plan mode", () => {
  it("says a turn this host started in plan mode is one", async () => {
    const { driver, internal, sent } = harness();
    internal.attached.add("t1");
    internal.threads.set("t1", {});
    internal.settings.set("t1", { model: "gpt-5.4", plan: true });
    await driver.prompt("t1", [{ type: "text", text: "plan it" }], "c1");
    internal.onNotification("turn/started", { threadId: "t1", turn: { id: "turn-new", items: [], status: "inProgress" } }, "own");
    internal.onNotification("turn/completed", { threadId: "t1", turn: { id: "turn-new", items: [], status: "completed" } }, "own");
    internal.onNotification("turn/started", { threadId: "t1", turn: { id: "turn-other", items: [], status: "inProgress" } }, "own");
    const starts = updatesOf(sent).filter((update) => update.sessionUpdate === "ls_turn" && update.state === "started");
    expect(starts).toEqual([
      { sessionUpdate: "ls_turn", state: "started", turnId: "turn-new", mode: "plan" },
      { sessionUpdate: "ls_turn", state: "started", turnId: "turn-other" },
    ]);
  });
});
