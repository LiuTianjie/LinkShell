import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST_PROTOCOL, RpcError } from "@linkshell/wire";
import type { ContentBlock, SessionEvent, SessionNotice, SessionSummary, SessionUpdate } from "@linkshell/wire";
import type { AgentDriver, DiscoveredSession, DriverHost, HistoryItem } from "../src/drivers/types.js";
import type { DriverBehavior } from "../src/drivers/behavior.js";
import { ensureIdentity } from "../src/gateway.js";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";
import { SessionHub } from "../src/hub.js";
import { HostStore } from "../src/store.js";

class FakeDriver implements AgentDriver {
  constructor(readonly id = "fake") {}
  readonly label = "Fake";
  tier: "multi_client" | "handoff" = "multi_client";
  readonly capabilities = { interrupt: true, steer: false, permissions: true, images: false, fork: false, models: false, modes: false };
  get behavior(): DriverBehavior {
    return { desktop: this.tier, history: "native-snapshot", turnCompletion: "native-events", busyInput: this.capabilities.steer ? "native-steer" : "queue", fork: "context", detach: "local-only" };
  }
  host!: DriverHost;
  history: HistoryItem[] = [];
  attachGate?: Promise<void>;
  attachCalls = 0;
  prompts: { nativeId: string; content: ContentBlock[]; clientMessageId: string }[] = [];
  answers: { requestId: string; optionId: string }[] = [];
  sessions: DiscoveredSession[] = [{ nativeId: "s1", cwd: "/w/app", createdAt: 1, updatedAt: 1 }];
  archives: string[] = [];
  nativeSessionAvailability?: AgentDriver["nativeSessionAvailability"];
  listModels?: AgentDriver["listModels"];
  setConfig?: AgentDriver["setConfig"];
  answerQuestion?: AgentDriver["answerQuestion"];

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
  async archivedSessions() { return this.archives; }
  async createSession(options: { cwd: string }) {
    return { nativeId: "new", cwd: options.cwd, createdAt: 2, updatedAt: 2 };
  }
  async attach() {
    this.attachCalls += 1;
    await this.attachGate;
    return this.history;
  }
  detachWhenIdle = false;
  detaches = 0;
  async detach() { this.detaches += 1; }
  async prompt(nativeId: string, content: ContentBlock[], clientMessageId: string) {
    this.prompts.push({ nativeId, content, clientMessageId });
    return "started" as const;
  }
  cancels = 0;
  async cancel() {
    this.cancels += 1;
  }
  async respondPermission(_nativeId: string, requestId: string, optionId: string) {
    this.answers.push({ requestId, optionId });
  }
  watches: boolean[] = [];
  watched(_nativeId: string, open: boolean) {
    this.watches.push(open);
  }
  emit(update: SessionUpdate, itemId?: string, nativeId = "s1") {
    this.host.update(this.id, nativeId, update, itemId);
  }
}

const text = (t: string): ContentBlock => ({ type: "text", text: t });
const chunk = (messageId: string, t: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", messageId, content: text(t) });

let dir: string;
let store: HostStore;
let driver: FakeDriver;
let hub: SessionHub;
let summaries: SessionSummary[];

function collector() {
  const events: SessionEvent[] = [];
  const notices: SessionNotice[] = [];
  const windows: number[] = [];
  return { events, notices, windows, subscriber: { event: (e: SessionEvent) => events.push(e), notice: (notice: SessionNotice) => notices.push(notice), window: (seq: number) => windows.push(seq) } };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lsh-hub-"));
  store = new HostStore(join(dir, "state.db"));
  driver = new FakeDriver();
  hub = new SessionHub(store, [driver]);
  summaries = [];
  hub.onSummary((s) => summaries.push(s));
  await hub.start();
});

afterEach(async () => {
  await hub.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("SessionHub", () => {
  it("serves management and a ready agent while another agent is still starting", async () => {
    const slow = new FakeDriver("slow");
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const start = slow.start.bind(slow);
    slow.start = async host => { await blocked; return start(host); };
    const running = await startHost({ home: join(dir, "cold"), version: "test", drivers: () => [new FakeDriver(), slow], backgroundAgentStartup: true });
    const client = await connectHost(running.paths.hostSocket);
    try {
      expect((await client.call("machine.info", {})).hostVersion).toBe("test");
      const { session } = await client.call("sessions.create", { agent: "fake", cwd: dir });
      expect(session.agent).toBe("fake");
      const pending = client.call("sessions.create", { agent: "slow", cwd: dir });
      release();
      expect((await pending).session.agent).toBe("slow");
    } finally { release(); client.close(); await running.stop(); }
  });

  it("detaches a session nobody has open from a driver that pays to follow it, not while something runs, and attaches it again", async () => {
    driver.detachWhenIdle = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sessionId = hub.listSessions({}).sessions[0]!.id;
      const first = collector();
      await hub.subscribe(sessionId, 0, first.subscriber);
      driver.emit({ sessionUpdate: "ls_turn", state: "started", turnId: "t1" });
      hub.unsubscribe(sessionId, first.subscriber);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(driver.detaches).toBe(0);

      driver.emit({ sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "end_turn" });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(driver.detaches).toBe(1);

      const again = collector();
      await hub.subscribe(sessionId, 0, again.subscriber);
      expect(driver.attachCalls).toBe(2);
      // Open again before the time is up: it stays attached.
      hub.unsubscribe(sessionId, again.subscriber);
      await vi.advanceTimersByTimeAsync(60_000);
      await hub.subscribe(sessionId, 0, again.subscriber);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(driver.detaches).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles native archives omitted from discovery without deleting history or hiding older active sessions", async () => {
    driver.history = [{ itemId: "m0", updates: [chunk("m0", "still readable")] }];
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    store.patchSession("fake:s1", { state: "running", title: "Native title" });
    await hub.rename("fake:s1", "Local title");
    driver.sessions = [{ nativeId: "s2", cwd: "/w/app", createdAt: 2, updatedAt: 2 }];
    driver.archives = ["s1", "unknown"];
    await hub.refreshDiscovery();
    expect(hub.listSessions({}).sessions.map((s) => s.id)).toEqual(["fake:s2"]);
    expect(hub.getSession("fake:s1")).toMatchObject({ archived: true, state: "idle", updatedAt: 1 });
    expect(store.readEvents("fake:s1", 0, 10).some((event) => event.update.sessionUpdate === "agent_message_chunk")).toBe(true);
    expect(store.getSession("fake:unknown")).toBeUndefined();
    expect(summaries.at(-1)).toMatchObject({ id: "fake:s1", archived: true });
    await hub.rename("fake:s1", "");
    expect(hub.getSession("fake:s1").title).toBe("Native title");

    driver.sessions = [{ nativeId: "s1", cwd: "/w/app", createdAt: 1, updatedAt: 1, state: "idle", archived: false }];
    driver.archives = [];
    await hub.refreshDiscovery();
    expect(hub.listSessions({}).sessions.map((s) => s.id)).toEqual(["fake:s2", "fake:s1"]);
  });

  it("reconciles archives when restarting with a cached running session", async () => {
    await hub.stop();
    store.patchSession("fake:s1", { state: "running" });
    driver.sessions = [];
    driver.archives = ["s1"];
    hub = new SessionHub(store, [driver]);
    await hub.start({ discoveryIntervalMs: 0 });
    expect(hub.listSessions({}).sessions).toEqual([]);
    expect(hub.getSession("fake:s1")).toMatchObject({ archived: true, state: "idle" });
  });

  it("keeps repeated history load failures out of execution state and history, then retries successfully", async () => {
    store.appendEvent("fake:s1", chunk("cached", "cached reply"), 1);
    const attach = vi.spyOn(driver, "attach")
      .mockRejectedValueOnce(new Error("unreadable history"))
      .mockRejectedValueOnce(new Error("unreadable history"));
    const got = collector();
    const failed = await hub.subscribe("fake:s1", 0, got.subscriber);
    expect(got.events.map((event) => event.update)).toEqual([chunk("cached", "cached reply")]);
    expect(got.notices).toEqual([expect.objectContaining({ severity: "warning", description: expect.stringContaining("unreadable history") })]);
    expect(failed.session.state).toBe("idle");
    expect(failed.session.updatedAt).toBe(1);
    hub.unsubscribe("fake:s1", got.subscriber);
    const repeated = collector();
    const second = await hub.subscribe("fake:s1", failed.session.lastSeq, repeated.subscriber);
    expect(second.session).toMatchObject({ state: "idle", lastSeq: failed.session.lastSeq, updatedAt: 1 });
    expect(repeated.events).toEqual([]);
    expect(repeated.notices).toHaveLength(1);
    expect(store.readEvents("fake:s1", 0).map((event) => event.update)).toEqual([chunk("cached", "cached reply")]);
    hub.unsubscribe("fake:s1", repeated.subscriber);
    driver.history = [{ itemId: "restored", updates: [chunk("restored", "restored reply")] }];
    const retry = collector();
    await hub.subscribe("fake:s1", failed.session.lastSeq, retry.subscriber);
    expect(attach).toHaveBeenCalledTimes(3);
    expect(retry.events.map((event) => event.update)).toContainEqual(chunk("restored", "restored reply"));
    expect(retry.notices).toEqual([]);
  });

  it("hides confirmed missing native sessions without deleting the cache, and restores them outside discovery", async () => {
    store.appendEvent("fake:s1", chunk("cached", "cached reply"), 1);
    let availability: "unknown" | "missing" | "available" = "unknown";
    driver.nativeSessionAvailability = () => availability;
    const removed: string[] = [];
    hub.onRemoved((id) => removed.push(id));
    driver.sessions = [];
    await hub.refreshDiscovery();
    expect(hub.listSessions({}).sessions.map((session) => session.id)).toEqual(["fake:s1"]);
    expect(removed).toEqual([]);

    availability = "missing";
    await hub.refreshDiscovery();
    expect(hub.listSessions({ includeArchived: true }).sessions).toEqual([]);
    expect(await hub.listProjects()).toEqual([]);
    expect(() => hub.getSession("fake:s1")).toThrow("原始记录已不存在");
    await expect(hub.subscribe("fake:s1", 0, collector().subscriber)).rejects.toMatchObject({ appCode: "not_found" });
    expect(removed).toEqual(["fake:s1"]);
    expect(store.isRemoved("fake:s1")).toBe(false);
    expect(store.readEvents("fake:s1", 0).map((event) => event.update)).toContainEqual(chunk("cached", "cached reply"));
    await hub.refreshDiscovery();
    expect(removed).toEqual(["fake:s1"]);
    const reconnectedRemovals: string[] = [];
    hub.onRemoved((id) => reconnectedRemovals.push(id));
    expect(reconnectedRemovals).toEqual(["fake:s1"]);

    availability = "available";
    await hub.refreshDiscovery();
    expect(hub.listSessions({}).sessions.map((session) => session.id)).toEqual(["fake:s1"]);
    const restored = collector();
    await hub.subscribe("fake:s1", 0, restored.subscriber);
    expect(restored.events.map((event) => event.update)).toContainEqual(chunk("cached", "cached reply"));
    expect(restored.events.some((event) => event.update.sessionUpdate === "ls_error")).toBe(false);
    const afterRestoration: string[] = [];
    hub.onRemoved((id) => afterRestoration.push(id));
    expect(afterRestoration).toEqual([]);
  });

  it("hides, and never deletes, a session whose driver no longer finds it in the agent's files", async () => {
    store.appendEvent("fake:s1", chunk("cached", "cached reply"), 1);
    let exists = false;
    driver.nativeSessionAvailability = () => (exists ? "available" : "missing");
    driver.sessions = [];
    await hub.refreshDiscovery();
    expect(hub.listSessions({ includeArchived: true }).sessions).toEqual([]);
    expect(store.isRemoved("fake:s1")).toBe(false);
    expect(store.readEvents("fake:s1", 0).map((event) => event.update)).toContainEqual(chunk("cached", "cached reply"));

    // The agent moved its files and a later driver finds them again.
    exists = true;
    await hub.refreshDiscovery();
    expect(hub.listSessions({}).sessions.map((session) => session.id)).toEqual(["fake:s1"]);
    const restored = collector();
    await hub.subscribe("fake:s1", 0, restored.subscriber);
    expect(restored.events.map((event) => event.update)).toContainEqual(chunk("cached", "cached reply"));
  });

  it("tells the driver when the session it asks about is running, and leaves the answer to it", async () => {
    const asked: (boolean | undefined)[] = [];
    driver.nativeSessionAvailability = (_nativeId, _cwd, active) => {
      asked.push(active);
      return active ? "unknown" : "missing";
    };
    driver.sessions = [];
    store.patchSession("fake:s1", { state: "running" });
    await hub.refreshDiscovery();
    expect(hub.listSessions({}).sessions.map((session) => session.id)).toEqual(["fake:s1"]);
    store.patchSession("fake:s1", { state: "idle" });
    await hub.refreshDiscovery();
    expect(hub.listSessions({ includeArchived: true }).sessions).toEqual([]);
    expect(asked).toEqual([true, false]);
  });

  it("hides a session that disappears while opening without logging an execution failure", async () => {
    let availability: "available" | "missing" = "available";
    driver.nativeSessionAvailability = () => availability;
    vi.spyOn(driver, "attach").mockImplementationOnce(async () => {
      availability = "missing";
      throw RpcError.app("history_unavailable", "record disappeared");
    });
    await expect(hub.subscribe("fake:s1", 0, collector().subscriber)).rejects.toMatchObject({ appCode: "not_found" });
    expect(hub.listSessions({}).sessions).toEqual([]);
    expect(store.readEvents("fake:s1", 0).some(({ update }) => update.sessionUpdate === "ls_error")).toBe(false);
  });

  it("repairs old history-only errors after restart without clearing genuine failed turns or rewriting the log", async () => {
    store.appendEvent("fake:s1", chunk("cached", "cached reply"), 1);
    store.upsertSession({ id: "fake:failed", agent: "fake", nativeId: "failed", cwd: "/w/app", createdAt: 1, updatedAt: 1, state: "error" });
    store.appendEvent("fake:failed", { sessionUpdate: "ls_turn", state: "ended", stopReason: "error" }, 1);
    store.appendEvent("fake:failed", { sessionUpdate: "ls_error", code: "agent_failed", message: "real execution failure" }, 1);
    for (const id of ["fake:s1", "fake:failed"]) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        store.appendEvent(id, { sessionUpdate: "ls_status", state: "error" }, 1);
        store.appendEvent(id, { sessionUpdate: "ls_error", code: "history_unavailable", message: "读取会话消息失败：unreadable history", hint: "重新打开会话可重试" }, 1);
      }
      store.patchSession(id, { state: "error" });
    }
    const original = store.readEvents("fake:s1", 0);
    await hub.stop();
    driver.sessions = [];
    hub = new SessionHub(store, [driver]);
    await hub.start({ discoveryIntervalMs: 0 });
    expect(hub.getSession("fake:s1")).toMatchObject({ state: "offline", updatedAt: 1 });
    expect(hub.getSession("fake:failed").state).toBe("error");
    expect(store.readEvents("fake:s1", 0).slice(0, original.length)).toEqual(original);

    const recovered = collector();
    const resumed = await hub.subscribe("fake:s1", original.at(-1)!.seq, recovered.subscriber);
    expect(recovered.windows).toEqual([0]);
    expect(resumed.startSeq).toBe(0);
    expect(recovered.events.map((event) => event.update)).toContainEqual(chunk("cached", "cached reply"));
    expect(recovered.events.some(({ update }) => update.sessionUpdate === "ls_error" || (update.sessionUpdate === "ls_status" && update.state === "error"))).toBe(false);
    expect(hub.history("fake:s1", hub.getSession("fake:s1").lastSeq + 1).events).toEqual(recovered.events);
    const failed = collector();
    await hub.subscribe("fake:failed", 0, failed.subscriber);
    expect(failed.events.filter(({ update }) => update.sessionUpdate === "ls_error").map(({ update }) => update)).toEqual([
      { sessionUpdate: "ls_error", code: "agent_failed", message: "real execution failure" },
    ]);
  });

  it("filters legacy persisted Codex diagnostic notices on replay while keeping genuine notices", async () => {
    store.appendEvent("fake:s1", chunk("cached", "cached reply"), 1);
    store.appendEvent("fake:s1", {
      sessionUpdate: "ls_notice",
      level: "warning",
      title: "Full-history hydration is deprecated for paginated threads; use `excludeTurns: true`, then page with `thread/turns/list` and `thread/items/list`.",
    }, 2);
    store.appendEvent("fake:s1", {
      sessionUpdate: "ls_notice",
      level: "warning",
      title: "Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. Codex will use the bundled bubblewrap in the meantime.",
    }, 3);
    store.appendEvent("fake:s1", {
      sessionUpdate: "ls_notice",
      level: "warning",
      title: "Configured service tier `ultrafast` is not advertised as supported for model `gpt-5.4` and will be omitted from requests.",
    }, 4);
    store.appendEvent("fake:s1", {
      sessionUpdate: "ls_notice",
      level: "warning",
      title: "Under-development features enabled: default_mode_request_user_input.",
    }, 5);
    store.appendEvent("fake:s1", {
      sessionUpdate: "ls_notice",
      level: "warning",
      title: "模型已切换：gpt-5 → gpt-5-mini",
    }, 6);
    const lastSeq = store.getSession("fake:s1")!.lastSeq;

    const resumed = collector();
    const result = await hub.subscribe("fake:s1", lastSeq, resumed.subscriber);
    expect(resumed.windows).toEqual([0]);
    expect(result.startSeq).toBe(0);
    const notices = resumed.events.filter(({ update }) => update.sessionUpdate === "ls_notice").map(({ update }) => update);
    expect(notices).toEqual([{ sessionUpdate: "ls_notice", level: "warning", title: "模型已切换：gpt-5 → gpt-5-mini" }]);
    expect(hub.history("fake:s1", lastSeq + 1).events.filter(({ update }) => update.sessionUpdate === "ls_notice")).toHaveLength(1);
  });

  it("does not report a fresh session without messages as a load failure", async () => {
    vi.spyOn(driver, "attach").mockRejectedValueOnce(RpcError.app("not_ready", "no messages yet"));
    const got = collector();
    await hub.subscribe("fake:s1", 0, got.subscriber);
    expect(got.events).toEqual([]);
    expect(got.notices).toEqual([]);
  });

  it("keeps durable task status and output independent of turn completion and rejects broad cancellation", async () => {
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    const task = { id: "b1", toolCallId: "c1", title: "build", kind: "shell" as const, startedAt: 1, state: "running" as const };
    driver.emit({ sessionUpdate: "ls_task", task });
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "c1", title: "build", kind: "execute", status: "in_progress" });
    driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "c1", appendOutput: "before\n" });
    driver.emit({ sessionUpdate: "ls_turn", state: "ended" });
    driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "c1", appendOutput: "after 世界\n" });
    expect(hub.getSession("fake:s1").tasks).toEqual({ total: 1, running: 1 });
    expect(hub.taskOutput("fake:s1", "b1").text).toBe("before\nafter 世界\n");
    await expect(hub.stopTask("fake:s1", "b1")).rejects.toThrow("不能在 LinkShell 中停止");
    expect(driver.cancels).toBe(0);
    driver.emit({ sessionUpdate: "ls_task", task: { ...task, state: "failed", exitCode: 3 } });
    const restored = new SessionHub(store, [driver]);
    expect(restored.tasks("fake:s1")[0]).toMatchObject({ id: "b1", state: "failed", exitCode: 3 });
    expect(hub.getSession("fake:s1").tasks).toEqual({ total: 1, running: 0 });
    expect(hub.tasks("fake:s1")[0]!.lastSeq).toBeGreaterThan(1);
  });
  it("discovers sessions on start", () => {
    expect(hub.listSessions({}).sessions.map((s) => s.id)).toEqual(["fake:s1"]);
  });

  it("offers a session still driven at the desk the commands its agent named elsewhere", async () => {
    driver.tier = "handoff";
    driver.sessions = [
      { nativeId: "s1", cwd: "/w/app", createdAt: 1, updatedAt: 1 },
      { nativeId: "s2", cwd: "/w/app", createdAt: 1, updatedAt: 2 },
      { nativeId: "s3", cwd: "/w/other", createdAt: 1, updatedAt: 3 },
      { nativeId: "s4", cwd: "/w/elsewhere", createdAt: 1, updatedAt: 4 },
    ];
    await hub.refreshDiscovery();
    const names = (events: SessionEvent[]) =>
      events.flatMap((e) => (e.update.sessionUpdate === "available_commands_update" ? [e.update.availableCommands.map((c) => c.name)] : []));
    const commands = (...list: string[]): SessionUpdate => ({
      sessionUpdate: "available_commands_update",
      availableCommands: list.map((name) => ({ name, description: "" })),
    });

    // Nothing known yet: nothing to offer.
    const none = collector();
    await hub.subscribe("fake:s4", 0, none.subscriber);
    expect(names(none.events)).toEqual([]);

    // The agent ran here for s2 and s3 and said what it can do there.
    await hub.subscribe("fake:s2", 0, collector().subscriber);
    await hub.subscribe("fake:s3", 0, collector().subscriber);
    driver.emit(commands("compact", "app-skill"), undefined, "s2");
    driver.emit(commands("compact", "other-skill"), undefined, "s3");

    // Same folder first; any other of the agent's sessions otherwise. It doesn't count as activity.
    const same = collector();
    await hub.subscribe("fake:s1", 0, same.subscriber);
    expect(names(same.events)).toEqual([["compact", "app-skill"]]);
    expect(hub.getSession("fake:s1").updatedAt).toBe(1);
    const any = collector();
    hub.unsubscribe("fake:s4", none.subscriber);
    await hub.subscribe("fake:s4", 0, any.subscriber);
    expect(names(any.events)).toHaveLength(1);

    // Its own list, once it has one, is the one that counts — and nothing more is borrowed.
    driver.emit(commands("compact", "mine"), undefined, "s1");
    const again = collector();
    await hub.subscribe("fake:s1", 0, again.subscriber);
    expect(names(again.events)).toEqual([["compact", "app-skill"], ["compact", "mine"]]);
  });

  it("keeps the times of imported history when the agent only says when the session last changed", async () => {
    // Discovered with one time for both (ACP agents, Claude): created "now", but its messages are from before.
    driver.sessions = [{ nativeId: "s1", cwd: "/w/app", createdAt: 5000, updatedAt: 5000 }];
    await hub.refreshDiscovery();
    driver.history = [
      { itemId: "m0", ts: 1000, updates: [chunk("m0", "first")] },
      { itemId: "m1", updates: [chunk("m1", "no time of its own")] },
      { itemId: "m2", ts: 3000, updates: [chunk("m2", "later")] },
      { itemId: "m3", ts: 9000, updates: [chunk("m3", "never after its last change")] },
    ];
    const got = collector();
    await hub.subscribe("fake:s1", 0, got.subscriber);
    expect(got.events.map((e) => e.ts)).toEqual([1000, 1000, 3000, 5000]);
  });

  it("imports history on first subscribe, then streams live events with no gap", async () => {
    driver.history = [{ itemId: "m0", updates: [chunk("m0", "old"), { sessionUpdate: "ls_message_done", messageId: "m0", role: "agent" }] }];
    const first = collector();
    await hub.subscribe("fake:s1", 0, first.subscriber);
    driver.emit(chunk("m1", "new"));
    expect(first.events.map((e) => e.seq)).toEqual([1, 2, 3]);

    // A second client that already has seq 2 gets exactly the rest, then live.
    const second = collector();
    await hub.subscribe("fake:s1", 2, second.subscriber);
    driver.emit(chunk("m1", "er"));
    expect(second.events.map((e) => e.seq)).toEqual([3, 4]);
    expect(first.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(driver.attachCalls).toBe(1);
  });

  it("tells the driver when the first device opens a session and when the last one leaves", async () => {
    const first = collector();
    const second = collector();
    await hub.subscribe("fake:s1", 0, first.subscriber);
    await hub.subscribe("fake:s1", 0, second.subscriber);
    expect(driver.watches).toEqual([true]);
    hub.unsubscribe("fake:s1", first.subscriber);
    expect(driver.watches).toEqual([true]);
    hub.unsubscribe("fake:s1", second.subscriber);
    // (Leaving twice is leaving once.)
    hub.unsubscribe("fake:s1", second.subscriber);
    expect(driver.watches).toEqual([true, false]);
  });

  it("buffers live updates during attach and drops completions the history already has", async () => {
    let release!: () => void;
    driver.attachGate = new Promise((resolve) => (release = resolve));
    driver.history = [{ itemId: "u1", updates: [{ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("hi") }] }];
    const { events, subscriber } = collector();
    const subscribing = hub.subscribe("fake:s1", 0, subscriber);
    // Arrives while history is still loading: the same user message (already in history) and a new chunk.
    driver.emit({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("hi") }, "u1");
    driver.emit(chunk("m1", "hello"));
    release();
    await subscribing;
    expect(events.map((e) => e.update.sessionUpdate)).toEqual(["user_message_chunk", "agent_message_chunk"]);
  });

  it("re-attach after a disconnect only appends items it has not logged", async () => {
    driver.history = [{ itemId: "m0", updates: [chunk("m0", "old")] }];
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    driver.host.detached("fake", "s1");
    driver.history = [
      { itemId: "m0", updates: [chunk("m0", "old")] },
      { itemId: "m1", updates: [chunk("m1", "made while we were away")] },
    ];
    const late = collector();
    await hub.subscribe("fake:s1", 1, late.subscriber);
    expect(driver.attachCalls).toBe(2);
    expect(late.events.map((e) => (e.update as { messageId?: string }).messageId)).toEqual(["m1"]);
  });

  it("titles from the first user message and previews the last agent reply", async () => {
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    driver.emit({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("Fix the flaky login test") }, "u1");
    driver.emit(chunk("m1", "Found it: "));
    driver.emit(chunk("m1", "a race in auth.ts"));
    const before = summaries.length;
    driver.emit({ sessionUpdate: "ls_message_done", messageId: "m1", role: "agent" }, "m1");
    const summary = hub.getSession("fake:s1");
    expect(summary.title).toBe("Fix the flaky login test");
    expect(summary.preview).toBe("Found it: a race in auth.ts");
    expect(summaries.length).toBe(before + 1);
  });

  it("does not deliver the same client message twice", async () => {
    expect(await hub.prompt("fake:s1", "c-1", [text("go")])).toBe("started");
    expect(await hub.prompt("fake:s1", "c-1", [text("go")])).toBe("duplicate");
    expect(driver.prompts).toHaveLength(1);
  });

  it("tracks permission requests, routes answers and clears leftovers when the turn ends", async () => {
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    const options = [
      { optionId: "accept", name: "Allow", kind: "allow_once" as const },
      { optionId: "decline", name: "Decline", kind: "reject_once" as const },
    ];
    driver.emit({ sessionUpdate: "ls_turn", state: "started", turnId: "t1" });
    driver.emit({ sessionUpdate: "ls_permission", requestId: "r1", title: "Run", options });
    driver.emit({ sessionUpdate: "ls_permission", requestId: "r2", title: "Run", options });
    expect(hub.getSession("fake:s1")).toMatchObject({ pendingPermissions: 2, state: "waiting" });

    await expect(hub.respondPermission("fake:s1", "r1", "nope")).rejects.toMatchObject({ appCode: "invalid_params" });
    await hub.respondPermission("fake:s1", "r1", "accept");
    expect(driver.answers).toEqual([{ requestId: "r1", optionId: "accept" }]);
    driver.emit({ sessionUpdate: "ls_permission_resolved", requestId: "r1", optionId: "accept" });
    driver.emit({ sessionUpdate: "ls_permission_resolved", requestId: "r1" }); // duplicate: ignored
    expect(hub.getSession("fake:s1").pendingPermissions).toBe(1);

    driver.emit({ sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "cancelled" });
    expect(hub.getSession("fake:s1")).toMatchObject({ pendingPermissions: 0, state: "idle" });
    const kinds = store.readEvents("fake:s1", 0).map((e) => e.update.sessionUpdate);
    expect(kinds.filter((k) => k === "ls_permission_resolved")).toHaveLength(2);
    await expect(hub.respondPermission("fake:s1", "r2", "accept")).rejects.toMatchObject({ appCode: "not_found" });
  });

  it("shows the live activity and the oldest pending permission in summaries", async () => {
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    const options = [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }];
    driver.emit({ sessionUpdate: "ls_turn", state: "started", turnId: "t1" });
    expect(hub.getSession("fake:s1").activity).toEqual({ kind: "thinking" });
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "c1", title: "npm test", kind: "execute", status: "in_progress" });
    expect(summaries.at(-1)?.activity).toEqual({ kind: "tool", title: "npm test", toolKind: "execute" });

    // Streaming text announces the change once, not once per chunk.
    const before = summaries.length;
    driver.emit(chunk("m1", "a"));
    driver.emit(chunk("m1", "b"));
    expect(summaries.length).toBe(before + 1);
    expect(hub.listSessions({}).sessions[0]?.activity).toEqual({ kind: "responding" });

    driver.emit({ sessionUpdate: "ls_permission", requestId: "r1", title: "Run rm", detail: "rm -rf build", options });
    driver.emit({ sessionUpdate: "ls_permission", requestId: "r2", title: "Run ls", options });
    expect(hub.getSession("fake:s1").permission).toMatchObject({ requestId: "r1", title: "Run rm", detail: "rm -rf build" });
    driver.emit({ sessionUpdate: "ls_permission_resolved", requestId: "r1", optionId: "accept" });
    expect(summaries.at(-1)?.permission?.requestId).toBe("r2");

    driver.emit({ sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "end_turn" });
    const done = hub.getSession("fake:s1");
    expect(done.activity).toBeUndefined();
    expect(done.permission).toBeUndefined();
    expect(summaries.at(-1)).not.toHaveProperty("activity");
  });

  it("imports history quietly: one summary, no live activity", async () => {
    driver.history = [
      { itemId: "u1", updates: [{ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("run tests") }] },
      { itemId: "t", updates: [{ sessionUpdate: "ls_turn", state: "started", turnId: "t" }] },
      { itemId: "c1", updates: [{ sessionUpdate: "tool_call", toolCallId: "c1", title: "npm test", kind: "execute", status: "completed" }] },
      { itemId: "c2", updates: [{ sessionUpdate: "tool_call", toolCallId: "c2", title: "npm run lint", kind: "execute", status: "completed" }] },
      { itemId: "m1", updates: [chunk("m1", "all green"), { sessionUpdate: "ls_message_done", messageId: "m1", role: "agent" }] },
    ];
    const before = summaries.length;
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    expect(summaries.length - before).toBe(1);
    const session = hub.getSession("fake:s1");
    expect(session).toMatchObject({ title: "run tests", preview: "all green", state: "idle" });
    expect(session.activity).toBeUndefined();
    expect(session.updatedAt).toBe(1);
  });

  describe("messages sent while a turn runs", () => {
    const queued = () => hub.getSession("fake:s1").queue?.map((entry) => entry.text) ?? [];
    const sent = () => driver.prompts.map((prompt) => (prompt.content[0] as { text: string }).text);
    const turn = (state: "started" | "ended") =>
      driver.emit(state === "started" ? { sessionUpdate: "ls_turn", state } : { sessionUpdate: "ls_turn", state, stopReason: "end_turn" });
    const send = (id: string, message: string) => hub.prompt("fake:s1", id, [text(message)], "queue");

    beforeEach(async () => {
      await hub.subscribe("fake:s1", 0, collector().subscriber);
    });

    it("wait in a queue everyone sees, and go out one per turn, in order", async () => {
      expect(await send("a", "first")).toBe("started");
      turn("started");
      expect(await send("b", "second")).toBe("queued");
      expect(await send("c", "third")).toBe("queued");
      expect(queued()).toEqual(["second", "third"]);
      expect(summaries.at(-1)?.queue?.map((entry) => entry.clientMessageId)).toEqual(["b", "c"]);
      expect(sent()).toEqual(["first"]);
      // A sub-agent finishing is not the turn ending.
      driver.emit({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn", parentToolCallId: "task" });
      expect(sent()).toEqual(["first"]);

      turn("ended");
      await Promise.resolve();
      expect(sent()).toEqual(["first", "second"]);
      expect(queued()).toEqual(["third"]);
      // While anything waits, a new message joins the queue rather than jumping it.
      turn("started");
      expect(await send("d", "fourth")).toBe("queued");
      turn("ended");
      await Promise.resolve();
      turn("started");
      turn("ended");
      await Promise.resolve();
      expect(sent()).toEqual(["first", "second", "third", "fourth"]);
      expect(queued()).toEqual([]);
      expect(summaries.at(-1)?.queue).toBeUndefined();
    });

    it("can be reordered and taken back", async () => {
      turn("started");
      await send("a", "one");
      await send("b", "two");
      await send("c", "three");
      hub.reorderQueue("fake:s1", ["c", "a"]);
      expect(queued()).toEqual(["three", "one", "two"]);
      expect(hub.unqueue("fake:s1", "a")).toBe(true);
      expect(hub.unqueue("fake:s1", "a")).toBe(false);
      expect(queued()).toEqual(["three", "two"]);
      // Taken back, it can be sent again (edited) under the same id.
      expect(await send("a", "one, reworded")).toBe("queued");
      expect(queued()).toEqual(["three", "two", "one, reworded"]);
    });

    it("can be sent at once: the running turn is stopped and the chosen message is next", async () => {
      turn("started");
      await send("a", "one");
      await send("b", "two");
      await hub.sendQueuedNow("fake:s1", "b");
      expect(driver.cancels).toBe(1);
      expect(queued()).toEqual(["two", "one"]);
      expect(sent()).toEqual([]);
      driver.emit({ sessionUpdate: "ls_turn", state: "ended", stopReason: "cancelled" });
      await Promise.resolve();
      expect(sent()).toEqual(["two"]);
      expect(queued()).toEqual(["one"]);
    });

    it("goes straight into the running turn when the agent takes input mid-turn", async () => {
      (driver.capabilities as { steer: boolean }).steer = true;
      turn("started");
      await send("a", "one");
      await send("b", "two");
      await hub.sendQueuedNow("fake:s1");
      expect(driver.cancels).toBe(0);
      expect(sent()).toEqual(["one"]);
      expect(queued()).toEqual(["two"]);
    });

    it("are dropped by stop", async () => {
      turn("started");
      await send("a", "one");
      await hub.cancel("fake:s1");
      expect(queued()).toEqual([]);
      turn("ended");
      await Promise.resolve();
      expect(sent()).toEqual([]);
    });

    it("go out as before when the client doesn't ask to queue", async () => {
      turn("started");
      expect(await hub.prompt("fake:s1", "a", [text("now")])).toBe("started");
      expect(sent()).toEqual(["now"]);
    });
  });

  it("creates a session, attaches it and sends the first prompt", async () => {
    const summary = await hub.createSession({ agent: "fake", cwd: "/w/other", prompt: [text("start")], clientMessageId: "c-9" });
    expect(summary).toMatchObject({ id: "fake:new", cwd: "/w/other" });
    expect(driver.prompts).toEqual([{ nativeId: "new", content: [text("start")], clientMessageId: "c-9" }]);
    await expect(hub.createSession({ agent: "missing", cwd: "/" })).rejects.toMatchObject({ appCode: "not_found" });
  });

  it("cancels setting changes queued before Stop without cancelling a later explicit choice", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const changed = vi.fn(async () => { entered(); await held; });
    driver.setConfig = changed;
    const first = hub.setConfig("fake:s1", "permissions", "auto");
    await started;
    const queued = hub.setConfig("fake:s1", "permissions", "full-access");
    const rejected = expect(queued).rejects.toMatchObject({ appCode: "busy" });
    await hub.cancel("fake:s1");
    release();
    await first;
    await rejected;
    expect(changed).toHaveBeenCalledTimes(1);
    await hub.setConfig("fake:s1", "permissions", "read-only");
    expect(changed).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenLastCalledWith("s1", "permissions", "read-only");
  });

  it("applies creation permissions before a first prompt and removes an unprompted session when settings fail", async () => {
    // Real agents allocate a fresh native ID; reusing "new" would hit the user's deletion tombstone.
    const create = vi.spyOn(driver, "createSession")
      .mockResolvedValueOnce({ nativeId: "configured", cwd: "/w/other", createdAt: 2, updatedAt: 2 })
      .mockResolvedValueOnce({ nativeId: "refused", cwd: "/w/other", createdAt: 3, updatedAt: 3 });
    driver.listModels = async () => ({ models: [], config: [{ id: "permissions", name: "Permissions", category: "mode", current: "read-only", values: [{ value: "read-only", name: "Read only" }, { value: "auto", name: "Auto" }] }] });
    const changed = vi.fn(async () => { expect(driver.prompts).toHaveLength(0); });
    driver.setConfig = changed;
    await hub.createSession({ agent: "fake", cwd: "/w/other", config: { permissions: "auto" }, prompt: [text("start")] });
    expect(changed).toHaveBeenCalledWith("configured", "permissions", "auto");
    expect(driver.prompts).toHaveLength(1);
    driver.prompts = [];
    driver.setConfig = async () => { throw new Error("settings refused"); };
    await expect(hub.createSession({ agent: "fake", cwd: "/w/other", config: { permissions: "auto" }, prompt: [text("do not run")] })).rejects.toThrow("settings refused");
    expect(driver.prompts).toHaveLength(0);
    expect(hub.listSessions({}).sessions.some((session) => session.id === "fake:refused")).toBe(false);
    expect(hub.getSession("fake:configured").id).toBe("fake:configured");
    const before = driver.attachCalls;
    await expect(hub.createSession({ agent: "fake", cwd: "/w/other", config: { permissions: "unknown" } })).rejects.toMatchObject({ appCode: "invalid_params" });
    expect(driver.attachCalls).toBe(before);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("holds another client's first prompt until creation settings are accepted", async () => {
    let release!: () => void;
    let setting!: () => void;
    const entered = new Promise<void>((resolve) => { setting = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    driver.listModels = async () => ({ models: [], config: [{ id: "permissions", name: "Permissions", category: "mode", current: "auto", values: [{ value: "read-only", name: "Read only" }] }] });
    driver.setConfig = async () => { setting(); await pending; };
    const creating = hub.createSession({ agent: "fake", cwd: "/w/other", config: { permissions: "read-only" } });
    await entered;
    const prompting = hub.prompt("fake:new", "another-client", [text("start")]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(driver.prompts).toHaveLength(0);
    release();
    await Promise.all([creating, prompting]);
    expect(driver.prompts).toEqual([{ nativeId: "new", clientMessageId: "another-client", content: [text("start")] }]);
  });

  it("deduplicates sessions.create by requestId while in flight and across reconnect retries", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let creates = 0;
    driver.createSession = async (options: { cwd: string }) => {
      creates += 1;
      await gate;
      return { nativeId: `dedup-${creates}`, cwd: options.cwd, createdAt: 10, updatedAt: 10 };
    };

    const first = hub.createSession({ agent: "fake", cwd: "/w/other", requestId: "req-1", prompt: [text("start")], clientMessageId: "c-1" });
    const second = hub.createSession({ agent: "fake", cwd: "/w/other", requestId: "req-1", prompt: [text("start")], clientMessageId: "c-1" });
    await Promise.resolve();
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.id).toBe("fake:dedup-1");
    expect(b.id).toBe("fake:dedup-1");
    expect(creates).toBe(1);
    expect(driver.prompts).toHaveLength(1);

    const third = await hub.createSession({ agent: "fake", cwd: "/w/other", requestId: "req-1", prompt: [text("start")], clientMessageId: "c-1" });
    expect(third.id).toBe("fake:dedup-1");
    expect(creates).toBe(1);
    expect(driver.prompts).toHaveLength(1);

    // A failed create is not cached, so a retry with the same requestId can succeed.
    driver.createSession = async () => { throw new Error("spawn failed"); };
    await expect(hub.createSession({ agent: "fake", cwd: "/w/other", requestId: "req-retry" })).rejects.toThrow("spawn failed");
    driver.createSession = async (options: { cwd: string }) => ({ nativeId: "recovered", cwd: options.cwd, createdAt: 11, updatedAt: 11 });
    const retried = await hub.createSession({ agent: "fake", cwd: "/w/other", requestId: "req-retry" });
    expect(retried.id).toBe("fake:recovered");
  });

  it("coalesces in-flight sessions.prompt retries instead of returning premature duplicate", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    driver.prompt = async (nativeId, content, clientMessageId) => {
      driver.prompts.push({ nativeId, content, clientMessageId });
      entered();
      await gate;
      return "started" as const;
    };

    const initial = hub.prompt("fake:s1", "c-inflight", [text("hello")]);
    await started;
    const retry = hub.prompt("fake:s1", "c-inflight", [text("hello")]);
    release();
    await expect(Promise.all([initial, retry])).resolves.toEqual(["started", "started"]);
    expect(driver.prompts).toHaveLength(1);
    await expect(hub.prompt("fake:s1", "c-inflight", [text("hello")])).resolves.toBe("duplicate");

    // When an in-flight delivery rejects, both callers see the error and a later retry can deliver.
    let failEntered!: () => void;
    let failNow!: (error: Error) => void;
    const failStarted = new Promise<void>((resolve) => { failEntered = resolve; });
    const failGate = new Promise<void>((_resolve, reject) => { failNow = reject; });
    driver.prompt = async () => {
      failEntered();
      await failGate;
      return "started" as const;
    };
    const failing = hub.prompt("fake:s1", "c-fail", [text("again")]);
    await failStarted;
    const failingRetry = hub.prompt("fake:s1", "c-fail", [text("again")]);
    const bothRejected = Promise.all([
      expect(failing).rejects.toThrow("socket closed"),
      expect(failingRetry).rejects.toThrow("socket closed"),
    ]);
    failNow(new Error("socket closed"));
    await bothRejected;

    driver.prompt = async (nativeId, content, clientMessageId) => {
      driver.prompts.push({ nativeId, content, clientMessageId });
      return "started" as const;
    };
    await expect(hub.prompt("fake:s1", "c-fail", [text("again")])).resolves.toBe("started");
  });

  it("atomically claims permission and question requests across simultaneous phone and desktop clicks", async () => {
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ];
    driver.emit({ sessionUpdate: "ls_turn", state: "started", turnId: "t1" });
    driver.emit({ sessionUpdate: "ls_permission", requestId: "p-race", title: "Run tool", options });

    // Invalid option still fails without locking out the valid click.
    await expect(hub.respondPermission("fake:s1", "p-race", "bogus")).rejects.toMatchObject({ appCode: "invalid_params" });

    let releasePerm!: () => void;
    const permGate = new Promise<void>((resolve) => { releasePerm = resolve; });
    let permCalls = 0;
    driver.respondPermission = async (_nativeId, requestId, optionId) => {
      permCalls += 1;
      await permGate;
      driver.answers.push({ requestId, optionId });
      driver.emit({ sessionUpdate: "ls_permission_resolved", requestId, optionId });
    };

    const phonePerm = hub.respondPermission("fake:s1", "p-race", "allow");
    const desktopPerm = hub.respondPermission("fake:s1", "p-race", "deny");
    releasePerm();
    await Promise.all([phonePerm, desktopPerm]);
    expect(permCalls).toBe(1);
    expect(driver.answers).toEqual([{ requestId: "p-race", optionId: "allow" }]);

    // Simultaneous question answers are likewise claimed once, and driver failure releases the claim.
    driver.emit({
      sessionUpdate: "ls_permission",
      requestId: "q-race",
      title: "Pick one",
      options: [],
      questions: [{ id: "env", title: "Env?", kind: "choice", options: [{ value: "prod", label: "prod" }, { value: "dev", label: "dev" }] }],
    });
    let questionCalls = 0;
    let shouldFail = true;
    let releaseQuestion!: () => void;
    let questionGate = new Promise<void>((resolve) => { releaseQuestion = resolve; });
    driver.answerQuestion = async (_nativeId, requestId) => {
      questionCalls += 1;
      await questionGate;
      if (shouldFail) throw new Error("temporary failure");
      driver.emit({ sessionUpdate: "ls_permission_resolved", requestId });
    };

    const fail1 = hub.answerQuestion("fake:s1", "q-race", [{ id: "env", values: ["prod"] }]);
    const fail2 = hub.answerQuestion("fake:s1", "q-race", [{ id: "env", values: ["dev"] }]);
    const bothFailed = Promise.all([
      expect(fail1).rejects.toThrow("temporary failure"),
      expect(fail2).rejects.toThrow("temporary failure"),
    ]);
    releaseQuestion();
    await bothFailed;
    expect(questionCalls).toBe(1);

    shouldFail = false;
    questionGate = new Promise<void>((resolve) => { releaseQuestion = resolve; });
    const ok1 = hub.answerQuestion("fake:s1", "q-race", [{ id: "env", values: ["prod"] }]);
    const ok2 = hub.answerQuestion("fake:s1", "q-race", [{ id: "env", values: ["dev"] }]);
    releaseQuestion();
    await Promise.all([ok1, ok2]);
    expect(questionCalls).toBe(2);
  });

  it("exposes getSession / findSession and forwards beforeId / nextBeforeId across equal timestamps", async () => {
    driver.sessions = [
      { nativeId: "s1", cwd: "/w/app", createdAt: 1, updatedAt: 10 },
      { nativeId: "s2", cwd: "/w/app", createdAt: 2, updatedAt: 10 },
      { nativeId: "s3", cwd: "/w/app", createdAt: 3, updatedAt: 10 },
    ];
    await hub.refreshDiscovery();

    expect(hub.getSession("fake:s2").id).toBe("fake:s2");
    expect(hub.findSession("fake:s2")?.id).toBe("fake:s2");
    expect(hub.findSession("fake:missing")).toBeUndefined();

    const first = hub.listSessions({ limit: 2 });
    expect(first.sessions).toHaveLength(2);
    expect(first.nextBefore).toBe(10);
    expect(first.nextBeforeId).toBe(first.sessions[1]!.id);

    const second = hub.listSessions({ limit: 2, before: first.nextBefore, beforeId: first.nextBeforeId });
    expect(second.sessions).toHaveLength(1);
    expect([...first.sessions, ...second.sessions].map((s) => s.id).sort()).toEqual(["fake:s1", "fake:s2", "fake:s3"]);
    expect(second.nextBefore).toBeUndefined();
    expect(second.nextBeforeId).toBeUndefined();
  });

  it("evicts idle detached LiveSession entries after 10 minutes only once turns and permissions are clear", async () => {
    driver.detachWhenIdle = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const liveMap = (hub as unknown as { live: Map<string, unknown> }).live;
      const sub = collector();
      await hub.subscribe("fake:s1", 0, sub.subscriber);
      expect(liveMap.has("fake:s1")).toBe(true);

      driver.emit({
        sessionUpdate: "ls_permission",
        requestId: "p-hold",
        title: "Approve",
        options: [{ optionId: "ok", name: "OK", kind: "allow_once" }],
      });
      hub.unsubscribe("fake:s1", sub.subscriber);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(liveMap.has("fake:s1")).toBe(true);
      expect(driver.detaches).toBe(0);

      driver.emit({ sessionUpdate: "ls_permission_resolved", requestId: "p-hold", optionId: "ok" });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(driver.detaches).toBe(1);
      expect(liveMap.has("fake:s1")).toBe(false);

      // A session driven without an active subscriber also detaches/evicts 10m after its turn ends, clearing claimedPermissions.
      const claimed = (hub as unknown as { claimedPermissions: Set<string> }).claimedPermissions;
      const created = await hub.createSession({ agent: "fake", cwd: "/w/other", prompt: [text("headless")] });
      driver.emit({ sessionUpdate: "ls_turn", state: "started", turnId: "t-headless" }, undefined, created.nativeId);
      driver.emit({
        sessionUpdate: "ls_permission",
        requestId: "p-headless",
        title: "Approve",
        options: [{ optionId: "ok", name: "OK", kind: "allow_once" }],
      }, undefined, created.nativeId);
      await hub.respondPermission(created.id, "p-headless", "ok");
      driver.emit({ sessionUpdate: "ls_turn", state: "ended", turnId: "t-headless", stopReason: "end_turn" }, undefined, created.nativeId);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(liveMap.has(created.id)).toBe(false);
      expect([...claimed].some((key) => key.startsWith(`${created.id}\n`))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces superseded draft text in summary preview when agent_message_chunk has replace: true", async () => {
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    driver.emit(chunk("m-rep", "superseded draft "));
    driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "m-rep", replace: true, content: text("final answer") });
    driver.emit({ sessionUpdate: "ls_message_done", messageId: "m-rep", role: "agent" });
    expect(hub.getSession("fake:s1").preview).toBe("final answer");
  });
});

describe("SessionHub discovery refresh", () => {
  it("deletes a session the agent no longer has", async () => {
    (driver as unknown as { delete: () => Promise<void> }).delete = async () => {
      throw new Error("no rollout found for thread id s1");
    };
    await hub.delete("fake:s1");
    expect(hub.listSessions({}).sessions).toEqual([]);
  });

  it("keeps a session where it was in the list when it is only opened", async () => {
    const before = hub.getSession("fake:s1").updatedAt;
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    // What an agent says about a session whenever one is opened: its state, who drives it, its settings.
    driver.emit({ sessionUpdate: "ls_status", state: "idle" });
    driver.emit({ sessionUpdate: "ls_driver", driver: "none" });
    driver.emit({ sessionUpdate: "ls_config", options: [] });
    expect(hub.getSession("fake:s1")).toMatchObject({ updatedAt: before, state: "idle" });
    // A turn starting is activity.
    driver.emit({ sessionUpdate: "ls_turn", state: "started" });
    expect(hub.getSession("fake:s1").updatedAt).toBeGreaterThan(before);
  });

  it("keeps a renamed session where it was in the list", async () => {
    const before = hub.getSession("fake:s1").updatedAt;
    expect((await hub.rename("fake:s1", "A better name")).title).toBe("A better name");
    // The agent recording the name touches its own files, and may report the new title itself.
    driver.sessions = [{ nativeId: "s1", cwd: "/w/app", createdAt: 1, updatedAt: Date.now(), title: "A better name" }];
    await hub.refreshDiscovery();
    await hub.subscribe("fake:s1", 0, collector().subscriber);
    driver.emit({ sessionUpdate: "session_info_update", title: "A better name" });
    expect(hub.getSession("fake:s1").updatedAt).toBe(before);
    // Real activity afterwards moves it as usual.
    driver.emit(chunk("m9", "working"));
    expect(hub.getSession("fake:s1").updatedAt).toBeGreaterThan(before);
  });

  it("picks up sessions started outside LinkShell and only announces real changes", async () => {
    const before = summaries.length;
    await hub.refreshDiscovery();
    expect(summaries.length).toBe(before); // nothing new
    driver.sessions = [
      ...driver.sessions,
      { nativeId: "s2", cwd: "/w/other", title: "Made in a plain terminal", createdAt: 5, updatedAt: 5 },
    ];
    await hub.refreshDiscovery();
    expect(summaries.slice(before).map((s) => s.id)).toEqual(["fake:s2"]);
    expect(hub.getSession("fake:s2").title).toBe("Made in a plain terminal");
  });

  it("populates machineInfo.capabilities and relayMachineId even when gateway is off", async () => {
    const home = join(dir, "no-gateway");
    const running = await startHost({ home, version: "0.10.136", drivers: () => [new FakeDriver()], log: () => {} });
    const client = await connectHost(running.paths.hostSocket);
    try {
      const info = await client.call("machine.info", {});
      expect(info.protocol).toBe(HOST_PROTOCOL);
      expect(info.relayMachineId).toBe(ensureIdentity(home).id);
      expect(info.capabilities).toEqual({
        sideChat: true,
        sessionTerminals: true,
        machineMetrics: true,
        keepAwake: true,
        gitDiff: true,
        projectFiles: true,
        clipboard: true,
        screenPrivacy: true,
        screenUnlock: true,
        fileManage: true,
        pushToStart: true,
        durableQueue: true,
        worktreeTriState: true,
        screenStructuredErrors: true,
        externalLockObservation: true,
        contentSearch: true,
        remoteUpgrade: false,
        remoteUpgradeProgress: false,
        live: process.platform === "darwin",
      });
    } finally {
      client.close();
      await running.stop();
    }
  });

  it("hydrates durable queued prompts after restart, returns full content on unqueue, and warns on indeterminate dispatches without replay", async () => {
    const home = join(dir, "durable-queue");
    const attachmentBlock: ContentBlock = {
      type: "resource_link",
      uri: "file:///w/app/design.pdf",
      name: "design.pdf",
      mimeType: "application/pdf",
    };
    const firstDriver = new FakeDriver();
    const firstHost = await startHost({ home, version: "test", drivers: () => [firstDriver], log: () => {} });
    const firstClient = await connectHost(firstHost.paths.hostSocket);
    try {
      await firstClient.call("sessions.subscribe", { sessionId: "fake:s1", fromSeq: 0 });
      firstDriver.emit({ sessionUpdate: "ls_turn", state: "started", turnId: "t1" });
      const blocks: ContentBlock[] = [text("queued with file"), attachmentBlock];
      expect(await firstClient.call("sessions.prompt", {
        sessionId: "fake:s1",
        clientMessageId: "q-1",
        content: blocks,
        whenBusy: "queue",
      })).toEqual({ delivery: "queued" });
      // Retrying an already-queued id is idempotent ("queued", not "duplicate") and does not duplicate queue entries.
      expect(await firstClient.call("sessions.prompt", {
        sessionId: "fake:s1",
        clientMessageId: "q-1",
        content: blocks,
        whenBusy: "queue",
      })).toEqual({ delivery: "queued" });
      expect(await firstClient.call("sessions.prompt", {
        sessionId: "fake:s1",
        clientMessageId: "q-2",
        content: [text("second queued")],
        whenBusy: "queue",
      })).toEqual({ delivery: "queued" });
      await firstClient.call("sessions.reorderQueue", { sessionId: "fake:s1", clientMessageIds: ["q-2", "q-1"] });

      // Simulate a third message that crashed mid-dispatch before driver accepted it.
      const internalStore = (firstHost.hub as unknown as { store: HostStore }).store;
      expect(internalStore.enqueueClientMessage("fake:s1", "q-inflight", [text("maybe sent")])).toBe("queued");
      expect(internalStore.markQueuedDispatching("fake:s1", "q-inflight")).toBe(true);
    } finally {
      firstClient.close();
      await firstHost.stop();
    }

    // Restart on the same SQLite database.
    const secondDriver = new FakeDriver();
    const secondHost = await startHost({ home, version: "test", drivers: () => [secondDriver], log: () => {} });
    const secondClient = await connectHost(secondHost.paths.hostSocket);
    try {
      // Never auto-replayed the indeterminate message.
      expect(secondDriver.prompts).toEqual([]);
      const { session } = await secondClient.call("sessions.get", { sessionId: "fake:s1" });
      expect(session?.queue).toEqual([
        { clientMessageId: "q-2", text: "second queued", images: 0 },
        { clientMessageId: "q-1", text: "queued with file", images: 0, attachments: 1 },
      ]);

      // Indeterminate dispatch surfaced as a warning ls_notice in the session log.
      const events: SessionEvent[] = [];
      secondClient.on("session.event", (event) => events.push(event));
      await secondClient.call("sessions.subscribe", { sessionId: "fake:s1", fromSeq: 0 });
      expect(events.some((e) => e.update.sessionUpdate === "ls_notice" && e.update.level === "warning" && e.update.detail?.includes("maybe sent"))).toBe(true);

      // v5 sessions.unqueue recovers full ContentBlock[] including resource_link across restarts/devices.
      const unqueued = await secondClient.call("sessions.unqueue", { sessionId: "fake:s1", clientMessageId: "q-1" });
      expect(unqueued).toEqual({ removed: true, content: [text("queued with file"), attachmentBlock] });

      // Cancel drops remaining durable queue rows so they never resurrect.
      await secondClient.call("sessions.cancel", { sessionId: "fake:s1" });
      expect((await secondClient.call("sessions.get", { sessionId: "fake:s1" })).session?.queue).toBeUndefined();
    } finally {
      secondClient.close();
      await secondHost.stop();
    }

    // Third restart confirms cancelled message did not resurrect and indeterminate notice was not duplicated.
    const thirdStore = new HostStore(join(home, "state.db"));
    try {
      expect(thirdStore.listQueuedMessages("fake:s1")).toEqual([]);
      const notices = thirdStore.readEvents("fake:s1", 0, 100).filter((e) => e.update.sessionUpdate === "ls_notice");
      expect(notices).toHaveLength(1);
    } finally {
      thirdStore.close();
    }
  });

  it("drains recovered durable queue cleanly when a new prompt arrives on an idle session after Host restart", async () => {
    const home = join(dir, "durable-queue-drain");
    const firstDriver = new FakeDriver();
    const firstHost = await startHost({ home, version: "0.10.136", drivers: () => [firstDriver], log: () => {} });
    const firstClient = await connectHost(firstHost.paths.hostSocket);
    try {
      await firstClient.call("sessions.subscribe", { sessionId: "fake:s1", fromSeq: 0 });
      firstDriver.emit({ sessionUpdate: "ls_turn", state: "started" });
      expect(
        await firstClient.call("sessions.prompt", {
          sessionId: "fake:s1",
          content: [text("recovered first")],
          clientMessageId: "q-rec-1",
          whenBusy: "queue",
        }),
      ).toEqual({ delivery: "queued" });
    } finally {
      firstClient.close();
      await firstHost.stop();
    }

    const secondDriver = new FakeDriver();
    const secondHost = await startHost({ home, version: "0.10.136", drivers: () => [secondDriver], log: () => {} });
    const secondClient = await connectHost(secondHost.paths.hostSocket);
    try {
      // Host restarted: session is idle with q-rec-1 recovered in live.held.
      // Sending a new message must drain q-rec-1 (not deadlock the idle session).
      const result = await secondClient.call("sessions.prompt", {
        sessionId: "fake:s1",
        content: [text("second after restart")],
        clientMessageId: "q-rec-2",
        whenBusy: "queue",
      });
      expect(result).toEqual({ delivery: "queued" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(secondDriver.prompts.map((p) => p.clientMessageId)).toEqual(["q-rec-1"]);
      // When q-rec-1 finishes, q-rec-2 drains in FIFO order.
      secondDriver.emit({ sessionUpdate: "ls_turn", state: "started" });
      secondDriver.emit({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(secondDriver.prompts.map((p) => p.clientMessageId)).toEqual(["q-rec-1", "q-rec-2"]);
    } finally {
      secondClient.close();
      await secondHost.stop();
    }
  });

  it("isolates hung driver warm-up and discovery with per-driver bulkhead timeouts", async () => {
    const hung = new FakeDriver("hung");
    hung.start = () => new Promise<never>(() => {});
    const healthy = new FakeDriver("healthy");
    const logs: string[] = [];
    const bulkheadStore = new HostStore(join(dir, "bulkhead.db"));
    const bulkheadHub = new SessionHub(bulkheadStore, [hung, healthy], (msg) => logs.push(msg));
    try {
      await bulkheadHub.start({ discoveryIntervalMs: 0, warmTimeoutMs: 60, discoveryTimeoutMs: 60 });
      // Hung driver timed out and cleared its warming lock so waitForAgent never blocks indefinitely.
      expect(bulkheadHub.waitForAgent({ agent: "hung" })).toBeUndefined();
      expect(bulkheadHub.listSessions({}).sessions.map((s) => s.id)).toEqual(["healthy:s1"]);
      expect(logs.some((line) => line.includes("hung") && line.includes("timed out"))).toBe(true);

      // Discovery bulkhead: one hung listSessions() never blocks another driver's discovery.
      const slowDiscovery = new FakeDriver("slow-disc");
      let slowInstalled = false;
      slowDiscovery.start = async (h) => {
        slowDiscovery.host = h;
        slowInstalled = true;
        return { installed: true, version: "1.0" };
      };
      slowDiscovery.status = () => ({ installed: slowInstalled, version: "1.0" });
      slowDiscovery.listSessions = async () => [];
      const fastDiscovery = new FakeDriver("fast-disc");
      const discHub = new SessionHub(bulkheadStore, [slowDiscovery, fastDiscovery], (msg) => logs.push(msg));
      try {
        await discHub.start({ discoveryIntervalMs: 0, warmTimeoutMs: 500, discoveryTimeoutMs: 60 });
        slowDiscovery.listSessions = () => new Promise<never>(() => {});
        fastDiscovery.sessions = [
          ...fastDiscovery.sessions,
          { nativeId: "fresh-2", cwd: "/w/app", createdAt: 10, updatedAt: 10 },
        ];
        await discHub.refreshDiscovery(50, 60);
        expect(discHub.listSessions({}).sessions.some((s) => s.id === "fast-disc:fresh-2")).toBe(true);
        expect(logs.some((line) => line.includes("slow-disc") && line.includes("timed out"))).toBe(true);
      } finally {
        await discHub.stop();
      }
    } finally {
      await bulkheadHub.stop();
      bulkheadStore.close();
    }
  });

  it("keeps updatedAt stable across idle attach, non-activity updates, missing discovery timestamps, and attach-window metadata bumps", async () => {
    const oldTs = Date.now() - 3 * 3_600_000;
    let discoveredUpdatedAt = oldTs;
    const stableDriver = new FakeDriver("stable");
    stableDriver.sessions = [
      { nativeId: "s-idle", cwd: "/w/app", createdAt: oldTs, updatedAt: discoveredUpdatedAt, state: "idle" },
    ];
    stableDriver.listSessions = async () => [
      { nativeId: "s-idle", cwd: "/w/app", createdAt: oldTs, updatedAt: discoveredUpdatedAt, state: "idle" },
    ];
    stableDriver.attach = async (nativeId) => {
      // Simulate an agent whose session/load or thread/resume touches its own metadata timestamp to now
      // and emits standing/non-activity updates (status, mode, notice) + historical replay info.
      discoveredUpdatedAt = Math.floor(Date.now() / 1000) * 1000;
      stableDriver.emit({ sessionUpdate: "ls_status", state: "idle", turnActive: false }, undefined, nativeId);
      stableDriver.emit({ sessionUpdate: "current_mode_update", currentModeId: "default" }, undefined, nativeId);
      stableDriver.emit({ sessionUpdate: "ls_notice", level: "info", title: "Loaded from cache" }, undefined, nativeId);
      return [
        {
          itemId: "h-info",
          ts: oldTs,
          updates: [{ sessionUpdate: "session_info_update", title: "Old Title", updatedAt: new Date().toISOString() }],
        },
        {
          itemId: "h-msg",
          ts: oldTs,
          updates: [{ sessionUpdate: "ls_message", messageId: "m1", role: "agent", content: [text("old reply")] }],
        },
      ];
    };

    const tsStore = new HostStore(join(dir, "stable-order.db"));
    const tsHub = new SessionHub(tsStore, [stableDriver], () => {});
    try {
      await tsHub.start({ discoveryIntervalMs: 0 });
      expect(tsHub.getSession("stable:s-idle").updatedAt).toBe(oldTs);

      // 1. Subscribing (clicking/opening) the idle session must NOT bump updatedAt.
      const sub = { event: () => {} };
      const joined = await tsHub.subscribe("stable:s-idle", 0, sub);
      expect(joined.session.updatedAt).toBe(oldTs);

      // 2. Subsequent discovery seeing the attach-window timestamp bump still preserves oldTs.
      await tsHub.refreshDiscovery();
      expect(tsHub.getSession("stable:s-idle").updatedAt).toBe(oldTs);

      // 3. Discovery omitting updatedAt (0) preserves existing updatedAt rather than fabricating Date.now().
      discoveredUpdatedAt = 0;
      await tsHub.refreshDiscovery();
      expect(tsHub.getSession("stable:s-idle").updatedAt).toBe(oldTs);

      // 4. Historical activity update carrying an explicit old ts does not stomp updatedAt with Date.now().
      stableDriver.host?.update("stable", "s-idle", {
        sessionUpdate: "ls_message",
        messageId: "m-hist",
        role: "agent",
        content: [text("historical reconciliation")],
      }, undefined, oldTs - 5000);
      expect(tsHub.getSession("stable:s-idle").updatedAt).toBe(oldTs);

      // 5. Real future activity (outside the attach window) DOES advance updatedAt.
      const realFutureTs = Date.now() + 10_000;
      discoveredUpdatedAt = realFutureTs;
      await tsHub.refreshDiscovery();
      expect(tsHub.getSession("stable:s-idle").updatedAt).toBe(realFutureTs);

      tsHub.unsubscribe("stable:s-idle", sub);
    } finally {
      await tsHub.stop();
      tsStore.close();
    }
  });

  it("does not pin LiveSession memory or block idle eviction for persisted queued_messages across restarts", async () => {
    const dbPath = join(dir, "queued-eviction.db");
    const firstStore = new HostStore(dbPath);
    const firstDriver = new FakeDriver("evict");
    firstDriver.detachWhenIdle = true;
    const firstHub = new SessionHub(firstStore, [firstDriver], () => {});
    try {
      await firstHub.start({ discoveryIntervalMs: 0 });
      const sub = { event: () => {} };
      await firstHub.subscribe("evict:s1", 0, sub);
      firstDriver.emit({ sessionUpdate: "ls_turn", state: "started" });
      expect(await firstHub.prompt("evict:s1", "q-evict-1", [text("wait after restart")], "queue")).toBe("queued");
      firstHub.unsubscribe("evict:s1", sub);
    } finally {
      await firstHub.stop();
      firstStore.close();
    }

    // Restart: persisted queued_messages must NOT eagerly allocate a LiveSession, yet summary.queue still reflects it.
    const secondStore = new HostStore(dbPath);
    const secondDriver = new FakeDriver("evict");
    secondDriver.detachWhenIdle = true;
    const detachedIds: string[] = [];
    secondDriver.detach = async (nativeId: string) => {
      detachedIds.push(nativeId);
    };
    const secondHub = new SessionHub(secondStore, [secondDriver], () => {});
    try {
      await secondHub.start({ discoveryIntervalMs: 0 });
      const liveMap = (secondHub as unknown as { live: Map<string, unknown> }).live;
      expect(liveMap.size).toBe(0);
      expect(secondHub.getSession("evict:s1").queue).toEqual([
        { clientMessageId: "q-evict-1", text: "wait after restart", images: 0 },
      ]);

      // Opening and closing an archived/idle session with persisted queued messages must still detach & evict cleanly.
      const sub = { event: () => {} };
      await secondHub.subscribe("evict:s1", 0, sub);
      expect(liveMap.has("evict:s1")).toBe(true);
      await secondHub.archive("evict:s1", true);
      secondHub.unsubscribe("evict:s1", sub);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(detachedIds).toContain("s1");
      expect(liveMap.has("evict:s1")).toBe(false);
      // Durable queue remains intact in SQLite and visible in summary.
      expect(secondHub.getSession("evict:s1").queue).toEqual([
        { clientMessageId: "q-evict-1", text: "wait after restart", images: 0 },
      ]);
    } finally {
      await secondHub.stop();
      secondStore.close();
    }
  });

  it("tracks running subagents/swarm via detail.state even after spawn call completes and announces updates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linkshell-hub-swarm-"));
    const store = new HostStore(join(dir, "state.db"));
    const driver = new FakeDriver("acp");
    const hub = new SessionHub(store, [driver], () => {});
    const summaries: SessionSummary[] = [];
    hub.onSummary((summary) => summaries.push(summary));

    try {
      await hub.start({ discoveryIntervalMs: 0 });
      const created = await hub.createSession({ agent: "acp", cwd: dir });
      const sid = created.id;
      const nid = created.nativeId;

      // Spawn call completes immediately (like Antigravity `swarm(action="add")` or background agent),
      // while the worker reports `detail.state = "running"`.
      driver.emit(
        {
          sessionUpdate: "tool_call",
          toolCallId: "swarm-w1",
          title: "math-markdown",
          kind: "other",
          status: "completed",
          detail: { type: "subagent", action: "spawn", name: "math-markdown", state: "running" },
        },
        undefined,
        nid,
      );

      expect(hub.getSession(sid).subagents).toEqual({ total: 1, running: 1 });
      expect(summaries.at(-1)?.subagents).toEqual({ total: 1, running: 1 });

      // Worker finishes -> detail.state transitions to "completed", tally drops to 0 and announces.
      driver.emit(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "swarm-w1",
          status: "completed",
          detail: { type: "subagent", action: "spawn", name: "math-markdown", state: "completed" },
        },
        undefined,
        nid,
      );

      expect(hub.getSession(sid).subagents).toEqual({ total: 1, running: 0 });
      expect(summaries.at(-1)?.subagents).toEqual({ total: 1, running: 0 });
    } finally {
      await hub.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not silently queue prompts when a multi_client session is externally locked (driver=desktop) while running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linkshell-hub-extlock-"));
    const store = new HostStore(join(dir, "state.db"));
    const lockedDriver = new FakeDriver("codex");
    lockedDriver.tier = "multi_client";
    let locked = true;
    lockedDriver.prompt = async (nativeId, content, clientMessageId) => {
      lockedDriver.prompts.push({ nativeId, content, clientMessageId });
      if (locked) throw RpcError.app("busy", "当前回合正在电脑上的 ChatGPT / Codex 桌面端运行");
      return "started" as const;
    };
    const hub = new SessionHub(store, [lockedDriver], () => {});
    try {
      await hub.start({ discoveryIntervalMs: 0 });
      const sid = "codex:s1";
      await hub.subscribe(sid, 0, collector().subscriber);
      lockedDriver.emit({ sessionUpdate: "ls_driver", driver: "desktop" }, undefined, "s1");
      lockedDriver.emit({ sessionUpdate: "ls_status", state: "running" }, undefined, "s1");
      expect(hub.getSession(sid)).toMatchObject({ state: "running", driver: "desktop" });

      // Normal client sends `whenBusy: "queue"` while running: must bypass local held queue and surface `busy`.
      await expect(hub.prompt(sid, "m-locked", [text("hello while locked")], "queue")).rejects.toMatchObject({
        appCode: "busy",
      });
      expect(lockedDriver.prompts).toHaveLength(1);
      expect(hub.getSession(sid).queue).toBeUndefined();

      // Once unlocked, sending succeeds directly into the session.
      locked = false;
      lockedDriver.emit({ sessionUpdate: "ls_driver", driver: "none" }, undefined, "s1");
      lockedDriver.emit({ sessionUpdate: "ls_status", state: "idle" }, undefined, "s1");
      await expect(hub.prompt(sid, "m-unlocked", [text("hello unlocked")], "queue")).resolves.toBe("started");
    } finally {
      await hub.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds stop() when a driver warm-up is still pending so host restart never stalls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linkshell-hub-stop-"));
    const store = new HostStore(join(dir, "state.db"));
    const slowDriver = new FakeDriver("codex");
    let releaseStart!: () => void;
    slowDriver.start = () =>
      new Promise((resolve) => {
        releaseStart = () => resolve({ id: "codex", name: "Codex", installed: true, authenticated: true });
      });
    const hub = new SessionHub(store, [slowDriver], () => {});
    try {
      await hub.start({ discoveryIntervalMs: 0, background: true, warmTimeoutMs: 30_000 });
      const startedAt = Date.now();
      await hub.stop();
      expect(Date.now() - startedAt).toBeLessThan(4_500);
    } finally {
      releaseStart?.();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SessionHub periodic discovery", () => {
  it.runIf(process.platform === "darwin" || process.platform === "win32")("lists a watched agent again only after its records change or while a session is in a turn", async () => {
    const watched = join(dir, "agent-records");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(watched);
    const agent = new FakeDriver("watched");
    let lists = 0;
    const list = agent.listSessions.bind(agent);
    agent.listSessions = async () => { lists += 1; return list(); };
    (agent as AgentDriver).discoveryWatch = () => [{ dir: watched }];
    const quiet = new SessionHub(store, [agent]);
    await quiet.start({ discoveryIntervalMs: 0 });
    try {
      const before = lists;
      await quiet.refreshDiscovery(50, 5_000, true);
      expect(lists).toBe(before + 1);
      await quiet.refreshDiscovery(50, 5_000, true);
      await quiet.refreshDiscovery(50, 5_000, true);
      expect(lists).toBe(before + 1);
      // An explicit refresh always lists.
      await quiet.refreshDiscovery();
      expect(lists).toBe(before + 2);
      agent.sessions = [{ nativeId: "s1", cwd: "/w/app", createdAt: 1, updatedAt: 3, state: "running" }];
      writeFileSync(join(watched, "s1.jsonl"), "{}\n");
      await vi.waitFor(async () => {
        await quiet.refreshDiscovery(50, 5_000, true);
        expect(lists).toBeGreaterThan(before + 2);
        // FSEvents can take several seconds to deliver under a fully loaded machine.
      }, { timeout: 15_000, interval: 100 });
      // In a turn: listed on every tick, until the listing shows it ended.
      const running = lists;
      await quiet.refreshDiscovery(50, 5_000, true);
      expect(lists).toBe(running + 1);
      agent.sessions = [{ nativeId: "s1", cwd: "/w/app", createdAt: 1, updatedAt: 3, state: "idle" }];
      await quiet.refreshDiscovery(50, 5_000, true);
      await quiet.refreshDiscovery(50, 5_000, true);
      expect(lists).toBe(running + 2);
    } finally {
      await quiet.stop();
    }
  }, 30_000);

  it("logs a failing discovery once per message and tries it less often", async () => {
    const failing = new FakeDriver("failing");
    let lists = 0;
    let message = "Authentication required";
    failing.listSessions = async () => { lists += 1; throw new Error(message); };
    const logs: string[] = [];
    const quiet = new SessionHub(store, [failing], (line) => logs.push(line));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await quiet.start({ discoveryIntervalMs: 0 });
      const failures = () => logs.filter((line) => line.includes("discovery failed"));
      expect(failures()).toHaveLength(0);
      await quiet.refreshDiscovery(50, 5_000, true);
      const first = lists;
      expect(failures()).toHaveLength(1);
      await quiet.refreshDiscovery(50, 5_000, true);
      expect(lists).toBe(first);
      for (let tick = 0; tick < 40; tick++) {
        vi.setSystemTime(Date.now() + 30_000);
        await quiet.refreshDiscovery(50, 5_000, true);
      }
      // 20 minutes of ticks: retried after 30 s, 1, 2, 4, then every 5 minutes, and said once.
      expect(lists - first).toBeGreaterThanOrEqual(5);
      expect(lists - first).toBeLessThanOrEqual(8);
      expect(failures()).toHaveLength(1);
      message = "other";
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await quiet.refreshDiscovery(50, 5_000, true);
      expect(failures()).toHaveLength(2);
      failing.listSessions = async () => { lists += 1; return []; };
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await quiet.refreshDiscovery(50, 5_000, true);
      expect(logs.some((line) => line.includes("failing discovery works again"))).toBe(true);
    } finally {
      vi.useRealTimers();
      await quiet.stop();
    }
  });
});
