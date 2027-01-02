import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent, SessionUpdate } from "@linkshell/wire";
import {
  AntigravityDriver,
  antigravityChildOutcome,
  antigravityInputMode,
  antigravitySlashMode,
  antigravityTurnMode,
  newTranscriptParseState,
  parseAntigravityTranscript,
  TranscriptTail,
} from "../src/drivers/acp/antigravity.js";
import type { DriverBehavior } from "../src/drivers/behavior.js";
import type { AgentDriver, DriverHost, HistoryItem } from "../src/drivers/types.js";
import { SessionHub } from "../src/hub.js";
import { HostStore } from "../src/store.js";

// How accurately the host reports what Antigravity's calls, sub-agents and background commands
// are doing, especially after the transcript is read again whole (a restart, a re-attach).

const line = (step: Record<string, unknown>) => `${JSON.stringify(step)}\n`;
const flat = (items: HistoryItem[]) => items.flatMap((item) => item.updates);
const lastStatus = (updates: SessionUpdate[], toolCallId: string) =>
  updates.filter((u) => (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") && u.toolCallId === toolCallId && u.status !== undefined)
    .map((u) => (u as { status: string }).status).at(-1);

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

interface Harness {
  host: unknown;
  ensureStarted: () => Promise<void>;
  languageServer: () => Promise<undefined>;
  emitDesktopConfig: () => Promise<void>;
  transcriptPathFor: (id: string) => string | undefined;
  isConversationRunningInDesktop: (id: string) => boolean;
  desktopRows: () => Map<string, { killed: boolean }> | undefined;
  desktopWatchers: Map<string, { timer: ReturnType<typeof setInterval> }>;
}

/** An Antigravity driver reading transcripts from `paths`, with the desktop app out of the picture. */
function desktopDriver(paths: Record<string, string>, options: { running?: Set<string>; killed?: Set<string> } = {}): AntigravityDriver & { harness: Harness } {
  const driver = new AntigravityDriver({ hostVersion: "test", env: { PATH: "" } });
  const harness = driver as unknown as Harness;
  harness.ensureStarted = async () => {};
  harness.languageServer = async () => undefined;
  harness.emitDesktopConfig = async () => {};
  harness.transcriptPathFor = (id) => paths[id];
  harness.isConversationRunningInDesktop = (id) => options.running?.has(id) ?? false;
  harness.desktopRows = () => new Map(Object.keys(paths).map((id) => [id, { killed: options.killed?.has(id) ?? false }]));
  return Object.assign(driver, { harness });
}

function stopWatchers(driver: { harness: Harness }): void {
  for (const watcher of driver.harness.desktopWatchers.values()) clearInterval(watcher.timer);
}

/** The real hub in front of a desktop-mode Antigravity driver. */
class HubFacingDriver implements AgentDriver {
  readonly id = "antigravity";
  readonly label = "Antigravity";
  readonly tier = "multi_client" as const;
  readonly behavior: DriverBehavior = { desktop: "multi_client", history: "native-snapshot", turnCompletion: "native-events", busyInput: "queue", fork: "context", detach: "local-only" };
  readonly capabilities = { interrupt: true, steer: false, permissions: true, images: false, fork: false, models: false, modes: false };
  constructor(readonly inner: AntigravityDriver & { harness: Harness }, private readonly cwd: string) {}
  async start(host: DriverHost) {
    this.inner.harness.host = host;
    return { installed: true, version: "1.0" };
  }
  async stop() { stopWatchers(this.inner); }
  status() { return { installed: true, version: "1.0" }; }
  async listSessions() { return [{ nativeId: "s1", cwd: this.cwd, createdAt: 1, updatedAt: 10 }]; }
  async createSession(options: { cwd: string }) { return { nativeId: "new", cwd: options.cwd, createdAt: 2, updatedAt: 2 }; }
  attach(nativeId: string, context: { cwd: string }) { return this.inner.attach(nativeId, context); }
  async detach() {}
  async prompt() { return "started" as const; }
  async cancel() {}
  async respondPermission() {}
}

async function open(store: HostStore, driver: HubFacingDriver): Promise<SessionEvent[]> {
  const hub = new SessionHub(store, [driver]);
  await hub.start();
  const events: SessionEvent[] = [];
  await hub.subscribe("antigravity:s1", 0, { event: (event) => events.push(event), window: () => {} });
  await hub.stop();
  return events;
}

describe("HostStore.openToolCalls", () => {
  it("lists the calls whose latest status is still pending or in progress, sub-agents' included", () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-open-calls-"));
    const store = new HostStore(join(dir, "state.db"));
    try {
      store.upsertSession({ id: "antigravity:s1", agent: "antigravity", nativeId: "s1", cwd: "/w", createdAt: 1, updatedAt: 1 });
      store.upsertSession({ id: "antigravity:s2", agent: "antigravity", nativeId: "s2", cwd: "/w", createdAt: 1, updatedAt: 1 });
      const call = (toolCallId: string, status: "pending" | "in_progress" | "completed" | "failed", parentToolCallId?: string): SessionUpdate =>
        ({ sessionUpdate: "tool_call", toolCallId, title: toolCallId, kind: "other", status, ...(parentToolCallId ? { parentToolCallId } : {}) });
      store.appendEvent("antigravity:s1", call("done", "in_progress"));
      store.appendEvent("antigravity:s1", { sessionUpdate: "tool_call_update", toolCallId: "done", status: "completed" });
      store.appendEvent("antigravity:s1", call("running", "in_progress"));
      store.appendEvent("antigravity:s1", { sessionUpdate: "tool_call_update", toolCallId: "running", rawOutput: { output: "partial" } });
      store.appendEvent("antigravity:s1", call("worker/agy:tc:1:0", "pending", "spawn"));
      store.appendEvent("antigravity:s1", call("failed", "failed"));
      // Reopened by a corrected launch: its latest status is what counts.
      store.appendEvent("antigravity:s1", call("reopened", "completed"));
      store.appendEvent("antigravity:s1", { sessionUpdate: "tool_call_update", toolCallId: "reopened", status: "in_progress" });
      store.appendEvent("antigravity:s2", call("elsewhere", "in_progress"));
      expect(store.openToolCalls("antigravity:s1").sort()).toEqual(["reopened", "running", "worker/agy:tc:1:0"]);
      expect(store.openToolCalls("antigravity:missing")).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("Antigravity calls read again whole", () => {
  it("stores the completion of a call that was logged while it ran, once, after the host restarts", async () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-reattach-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(
      path,
      line({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nrun the tests\n</USER_REQUEST>" }) +
        line({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [
          { id: "c-read", name: "read_file", args: { File: "/w/a.ts" } },
          { id: "c-test", name: "run_command", args: { CommandLine: "pnpm test", toolSummary: "Run tests" } },
        ] }) +
        line({ step_index: 2, type: "GENERIC", status: "DONE", content: "1: export {}" }),
    );
    const store = new HostStore(join(dir, "state.db"));
    try {
      // First reading: the test run has no output yet, so its step is logged with the call running.
      const first = await open(store, new HubFacingDriver(desktopDriver({ s1: path }), dir));
      expect(lastStatus(first.map((e) => e.update), "c-test")).toBe("in_progress");
      expect(store.openToolCalls("antigravity:s1")).toEqual(["c-test"]);

      // Nobody followed while it finished; then the host restarts and reads the transcript whole.
      appendFileSync(path, line({ step_index: 3, type: "GENERIC", status: "DONE", content: "Created At: x\nCompleted At: y\n12 passed" }) +
        line({ step_index: 4, type: "PLANNER_RESPONSE", content: "All tests pass." }));
      const second = await open(store, new HubFacingDriver(desktopDriver({ s1: path }), dir));
      const closing = second.filter((e) => e.update.sessionUpdate === "tool_call_update" && e.update.toolCallId === "c-test");
      expect(closing.map((e) => e.update)).toEqual([
        { sessionUpdate: "tool_call_update", toolCallId: "c-test", status: "completed", rawOutput: { output: "12 passed" } },
      ]);
      expect(store.openToolCalls("antigravity:s1")).toEqual([]);

      // A third reading adds nothing about it.
      const before = store.getSession("antigravity:s1")!.lastSeq;
      const third = await open(store, new HubFacingDriver(desktopDriver({ s1: path }), dir));
      expect(third.filter((e) => e.seq > before && "toolCallId" in e.update && e.update.toolCallId === "c-test")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("leaves a call open while its conversation may still run it", async () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-still-running-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ id: "c-long", name: "run_command", args: { CommandLine: "sleep 100" } }] }));
    const store = new HostStore(join(dir, "state.db"));
    try {
      await open(store, new HubFacingDriver(desktopDriver({ s1: path }), dir));
      await open(store, new HubFacingDriver(desktopDriver({ s1: path }), dir));
      expect(store.openToolCalls("antigravity:s1")).toEqual(["c-long"]);
    } finally {
      store.close();
    }
  });
});

describe("Antigravity calls that never return", () => {
  it("fails the calls of a cancelled reply, and of a reply the user cut off, both live and read whole", () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-cut-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [
      { id: "a", name: "run_command", args: { CommandLine: "ls" } },
      { id: "b", name: "read_file", args: { File: "/w/b" } },
    ] }));
    const tail = new TranscriptTail(path, newTranscriptParseState(), 0);
    const live = flat(tail.read(path).items);
    expect(lastStatus(live, "a")).toBe("in_progress");
    // The first returns; then the user's next message arrives instead of the second's output.
    appendFileSync(path, line({ step_index: 2, type: "GENERIC", status: "DONE", content: "ok" }) +
      line({ step_index: 4, type: "USER_INPUT", content: "<USER_REQUEST>\nwait\n</USER_REQUEST>" }) +
      line({ step_index: 5, type: "PLANNER_RESPONSE", status: "CANCELED", tool_calls: [{ id: "c", name: "read_file", args: { File: "/w/c" } }] }) +
      line({ step_index: 6, type: "USER_INPUT", content: "<USER_REQUEST>\nstop\n</USER_REQUEST>" }));
    const next = tail.read(path).items;
    expect(next.find((item) => item.itemId === "agy:tc-lost:1:1")?.updates).toEqual([{ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" }]);
    const nextUpdates = flat(next);
    expect([lastStatus(nextUpdates, "a"), lastStatus(nextUpdates, "c")]).toEqual(["completed", "failed"]);

    const whole = flat(parseAntigravityTranscript(path, 0).items);
    expect(["a", "b", "c"].map((id) => lastStatus(whole, id))).toEqual(["completed", "failed", "failed"]);
  });

  it("fails cancelled and refused tool outputs", () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-canceled-output-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ id: "x", name: "run_command", args: {} }, { id: "y", name: "edit_file", args: {} }] }) +
      line({ step_index: 2, type: "GENERIC", status: "CANCELED", content: "Tool execution was canceled" }) +
      line({ step_index: 3, type: "GENERIC", status: "INVALID", content: "invalid arguments" }));
    const whole = flat(parseAntigravityTranscript(path, 0).items);
    expect([lastStatus(whole, "x"), lastStatus(whole, "y")]).toEqual(["failed", "failed"]);
  });
});

describe("Antigravity sub-agent outcomes", () => {
  it("tells a finished, a parked, a killed-mid-work and a failed sub-agent apart", () => {
    const state = (lastActivity: "reply" | "call" | "wait" | "input" | "error" | "cancelled") => ({ ...newTranscriptParseState(), lastStepIndex: 3, lastStepAt: 1000, lastActivity });
    expect(antigravityChildOutcome(state("reply"), false)).toBe("completed");
    // A swarm worker parked on the board and retired by the coordinator finished its work.
    expect(antigravityChildOutcome(state("wait"), true)).toBe("completed");
    expect(antigravityChildOutcome(state("call"), true)).toBe("stopped");
    expect(antigravityChildOutcome(state("cancelled"), false)).toBe("stopped");
    expect(antigravityChildOutcome(state("error"), false)).toBe("failed");
    expect(antigravityChildOutcome(state("reply"), false, { at: 2000 })).toBe("failed");
    // Revived after the failure notice and finished since: the notice is old news.
    expect(antigravityChildOutcome(state("reply"), false, { at: 500 })).toBe("completed");
    expect(antigravityChildOutcome(undefined, false)).toBeUndefined();
    // The app's restart stopped every sub-agent: one that was mid-work was stopped, not finished.
    expect(antigravityChildOutcome(state("call"), false, undefined, 1500)).toBe("stopped");
    expect(antigravityChildOutcome(state("call"), false, undefined, 500)).toBe("completed");
  });

  it("puts each sub-agent's outcome on its spawning call when the session is opened", async () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-outcomes-"));
    const ids = {
      done: "31000000-0000-4000-8000-000000000001",
      killed: "32000000-0000-4000-8000-000000000002",
      broken: "33000000-0000-4000-8000-000000000003",
      busy: "34000000-0000-4000-8000-000000000004",
    };
    const paths: Record<string, string> = {};
    const write = (id: string, steps: Record<string, unknown>[]) => {
      const path = join(dir!, `${id}.jsonl`);
      writeFileSync(path, steps.map(line).join(""));
      paths[id] = path;
    };
    const spawn = (n: number, id: string) => [
      { step_index: n, type: "PLANNER_RESPONSE", tool_calls: [{ id: `spawn-${id.slice(-1)}`, name: "swarm", args: { action: "add", name: `w${id.slice(-1)}`, brief: "work" } }] },
      { step_index: n + 1, type: "GENERIC", status: "DONE", content: `{ "conversationId": "${id}" }` },
    ];
    write("root", [
      ...spawn(1, ids.done), ...spawn(3, ids.killed), ...spawn(5, ids.broken), ...spawn(7, ids.busy),
      { step_index: 9, type: "SYSTEM_MESSAGE", created_at: "2026-12-20T10:00:00Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-20T10:00:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Swarm Worker (w3) (worker) with id "${ids.broken}" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429)\n</SYSTEM_MESSAGE>` },
    ]);
    write(ids.done, [{ step_index: 0, type: "PLANNER_RESPONSE", tool_calls: [{ id: "p", name: "post_message", args: { text: "@coordinator [done]" } }, { id: "w", name: "swarm_wait", args: { since: 2 } }] },
      { step_index: 1, type: "GENERIC", status: "DONE", content: "posted" }, { step_index: 2, type: "GENERIC", status: "DONE", content: "Waiting" }]);
    write(ids.killed, [{ step_index: 0, type: "PLANNER_RESPONSE", tool_calls: [{ id: "e1", name: "edit_file", args: {} }, { id: "e2", name: "edit_file", args: {} }] },
      { step_index: 1, type: "GENERIC", status: "DONE", content: "ok" }]);
    write(ids.broken, [{ step_index: 0, type: "USER_INPUT", created_at: "2026-12-20T09:59:00Z", content: "<USER_REQUEST>\ngo\n</USER_REQUEST>" }]);
    write(ids.busy, [{ step_index: 0, type: "PLANNER_RESPONSE", tool_calls: [{ id: "r", name: "run_command", args: {} }] }]);

    const driver = desktopDriver({ s1: paths.root!, ...Object.fromEntries(Object.values(ids).map((id) => [id, paths[id]!])) }, { running: new Set([ids.busy]), killed: new Set([ids.killed]) });
    const updates: SessionUpdate[] = [];
    driver.harness.host = { update: (_a: string, _n: string, update: SessionUpdate) => updates.push(update), state: () => ({ get: () => undefined, set: () => {} }), detached: () => {}, log: () => {}, openToolCalls: () => [`${ids.killed.slice(0, 8)}/e2`] };
    try {
      const items = await driver.attach("s1", { cwd: dir });
      const all = flat(items);
      const outcome = (call: string) => all.filter((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === call && u.detail?.type === "subagent" && u.detail.state)
        .map((u) => (u as { detail: { state: string; canCancel?: boolean } }).detail).at(-1);
      expect(outcome("spawn-1")).toMatchObject({ state: "completed", canCancel: false });
      expect(outcome("spawn-2")).toMatchObject({ state: "stopped", canCancel: false });
      expect(outcome("spawn-3")).toMatchObject({ state: "failed" });
      expect(outcome("spawn-4")).toMatchObject({ state: "running", canCancel: true });
      // The killed worker's unanswered edit can't be running any more; the busy worker's command can.
      expect(items.find((item) => item.itemId === `agy:settle:${ids.killed.slice(0, 8)}/e2:failed`)?.updates).toEqual([
        { sessionUpdate: "tool_call_update", toolCallId: `${ids.killed.slice(0, 8)}/e2`, parentToolCallId: "spawn-2", status: "failed" },
      ]);
      expect(lastStatus(all, `${ids.busy.slice(0, 8)}/r`)).toBe("in_progress");
    } finally {
      stopWatchers(driver);
    }
  });
});

describe("Antigravity background commands, plans and goals", () => {
  it("follows a command that went to the background until the app says how it ended", () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-tasks-"));
    const path = join(dir, "transcript_full.jsonl");
    const notice = (content: string) => `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-17T08:44:42Z sender=s/task-7 priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`;
    writeFileSync(path,
      line({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [
        { id: "build", name: "run_command", args: { CommandLine: "xcodebuild", toolSummary: "Build the app" } },
        { id: "serve", name: "run_command", args: { CommandLine: "pnpm dev" } },
      ] }) +
      line({ step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-17T08:43:55Z", content: "Created At: x\nTool is running as a background task with task id: s/task-7\nTask Description: xcodebuild -scheme App\nTask logs are available at: file:///x/task-7.log\nLog output:\n..." }) +
      line({ step_index: 3, type: "GENERIC", status: "RUNNING", created_at: "2026-12-17T08:43:56Z", content: "Created At: x\nTool is running as a background task with task id: s/task-8\nTask Description: pnpm dev\nTask logs are available at: file:///x/task-8.log" }) +
      line({ step_index: 4, type: "SYSTEM_MESSAGE", content: notice('Task id "s/task-7" finished with result:\nDuration: 40s\nCommand exited with code 65.\n\nCommand output:\nerror: build failed') }) +
      line({ step_index: 5, type: "SYSTEM_MESSAGE", content: notice("[Notice] All your background tasks have been stopped due to server restart. Interrupted subagents are being resumed automatically.") }));
    const updates = flat(parseAntigravityTranscript(path, 0).items);
    // The calls themselves returned at once.
    expect([lastStatus(updates, "build"), lastStatus(updates, "serve")]).toEqual(["completed", "completed"]);
    const tasks = updates.flatMap((u) => (u.sessionUpdate === "ls_task" ? [u.task] : []));
    expect(tasks.map((t) => [t.id, t.state])).toEqual([["s/task-7", "running"], ["s/task-8", "running"], ["s/task-7", "failed"], ["s/task-8", "stopped"]]);
    expect(tasks[0]).toMatchObject({ kind: "shell", toolCallId: "build", title: "Build the app", command: "xcodebuild -scheme App", startedAt: Date.parse("2026-12-17T08:43:55Z") });
    expect(tasks[2]).toMatchObject({ exitCode: 65, endedAt: Date.parse("2026-12-17T08:44:42Z") });
  });

  it("stops background tasks immediately on manage_task kill without waiting for delayed SYSTEM_MESSAGE", () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-kill-"));
    const path = join(dir, "transcript_full.jsonl");
    const notice = (id: string) =>
      `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-17T08:45:00Z sender=${id} priority=MESSAGE_PRIORITY_LOW content=Task id "${id}" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>`;
    writeFileSync(
      path,
      line({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [
        { id: "c1", name: "run_command", args: { CommandLine: "host", toolSummary: "Dev host" } },
        { id: "c2", name: "run_command", args: { CommandLine: "metro", toolSummary: "Metro" } },
      ] }) +
      line({ step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-17T08:43:55Z", content: "Created At: x\nTool is running as a background task with task id: s/task-185" }) +
      line({ step_index: 3, type: "GENERIC", status: "RUNNING", created_at: "2026-12-17T08:43:56Z", content: "Created At: x\nTool is running as a background task with task id: s/task-186" }) +
      line({ step_index: 4, type: "PLANNER_RESPONSE", tool_calls: [
        { id: "k1", name: "manage_task", args: { Action: '"kill"', TaskId: '"s/task-185"' } },
        { id: "k2", name: "manage_task", args: { Action: '"kill"', TaskId: '"s/task-186"' } },
      ] }) +
      line({ step_index: 5, type: "GENERIC", status: "DONE", created_at: "2026-12-17T08:45:00Z", content: 'Created At: x\nTask "s/task-185" cancelled.' }) +
      line({ step_index: 6, type: "GENERIC", status: "DONE", created_at: "2026-12-17T08:45:00Z", content: 'Created At: x\nTask "s/task-186" cancelled.' }) +
      // Delayed low-priority SYSTEM_MESSAGE for task-185 arrives later; task-186's notice hasn't even flushed yet.
      line({ step_index: 7, type: "SYSTEM_MESSAGE", content: notice("s/task-185") }),
    );
    const updates = flat(parseAntigravityTranscript(path, 0).items);
    const tasks = updates.flatMap((u) => (u.sessionUpdate === "ls_task" ? [u.task] : []));
    // Both tasks transition to stopped immediately on manage_task kill, and the later SYSTEM_MESSAGE doesn't duplicate it.
    expect(tasks.map((t) => [t.id, t.state])).toEqual([
      ["s/task-185", "running"],
      ["s/task-186", "running"],
      ["s/task-185", "stopped"],
      ["s/task-186", "stopped"],
    ]);
  });

  it("shows the plan exit_plan_mode carries as a plan card", () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-plan-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ id: "exit", name: "exit_plan_mode", args: { plan: "# Plan\n1. Fix it" } }] }) +
      line({ step_index: 2, type: "GENERIC", status: "DONE", content: "Plan mode is off." }));
    expect(flat(parseAntigravityTranscript(path, 0).items).find((u) => u.sessionUpdate === "plan")).toEqual({
      sessionUpdate: "plan", planId: "agy-plan:exit", title: "Plan", entries: [], markdown: "# Plan\n1. Fix it",
    });
  });

  it("doesn't log another empty goal each time a session that never had one is opened", async () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-goal-once-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" }));
    const store = new HostStore(join(dir, "state.db"));
    try {
      for (let i = 0; i < 2; i++) await open(store, new HubFacingDriver(desktopDriver({ s1: path }), dir));
      expect(store.readEvents("antigravity:s1", 0).filter((e) => e.update.sessionUpdate === "ls_goal")).toEqual([]);
      // A goal that was set and ended is said once.
      appendFileSync(path, line({ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\n/goal ship it\n</USER_REQUEST>" }) +
        line({ step_index: 2, type: "PLANNER_RESPONSE", content: "Done <!-- GOAL_COMPLETE -->" }));
      for (let i = 0; i < 2; i++) await open(store, new HubFacingDriver(desktopDriver({ s1: path }), dir));
      const goals = store.readEvents("antigravity:s1", 0).filter((e) => e.update.sessionUpdate === "ls_goal").map((e) => e.update);
      expect(goals.filter((u) => u.sessionUpdate === "ls_goal" && u.goal === null).length).toBeLessThanOrEqual(1);
      expect(goals.at(-1)).toMatchObject({ goal: { status: "complete" } });
    } finally {
      store.close();
    }
  });
});


describe("Antigravity turn modes", () => {
  const request = (text: string, metadata = "") =>
    `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-21T11:02:08+08:00.\n${metadata}</ADDITIONAL_METADATA>`;
  const inputs: [string, string, string | undefined][] = [
    ["boost", request("/boost review the dive architecture", "/boost is a [Slash Command]:\n<ORCHESTRATOR>\nFor every incoming request, you must first decide which routine to follow\n</ORCHESTRATOR>\n"), "boost"],
    ["swarm", request("/swarm rebuild it", '/swarm is a [Slash Command]:\n<SKILL>The user requested you read and use the "swarm" skill. The path to the skill file is:\n/Users/x/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md</SKILL>\n'), "swarm"],
    ["teamwork", request("/teamwork improve the app", "/teamwork is a [Slash Command]:\n<TEAMWORK>\nThe user wants the teamwork multi-agent team to take on their request.\n</TEAMWORK>\n"), "teamwork"],
    ["an ordinary message", request("fix the login bug"), undefined],
    // Quoting a mode's tag in the request itself is not asking for the mode.
    ["a request that mentions a tag", request("why does <ORCHESTRATOR> show up in my logs?"), undefined],
  ];

  it.each(inputs)("reads %s from the metadata the app expands it into", (_name, content, mode) => {
    expect(antigravityInputMode(content, content.match(/<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/)![1]!)).toBe(mode);
  });

  it("falls back to the slash command's own text", () => {
    expect([antigravitySlashMode("/boost x"), antigravitySlashMode("/teamwork-preview"), antigravitySlashMode("/plan it"), antigravitySlashMode("/goal ship"), antigravitySlashMode("/compact"), antigravitySlashMode("/constructor"), antigravitySlashMode("boost")])
      .toEqual(["boost", "teamwork", "plan", "goal", undefined, undefined, undefined]);
    expect(antigravityInputMode("<USER_REQUEST>\n/swarm go\n</USER_REQUEST>", "/swarm go")).toBe("swarm");
  });

  it.each(inputs.slice(0, 4))("starts the desktop's turn for %s with its mode", async (_name, content, mode) => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-mode-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 0, type: "USER_INPUT", content: request("hello") }) + line({ step_index: 1, type: "PLANNER_RESPONSE", content: "hi" }));
    const running = new Set<string>();
    const driver = desktopDriver({ s1: path }, { running });
    const updates: SessionUpdate[] = [];
    driver.harness.host = { update: (_a: string, _n: string, update: SessionUpdate) => updates.push(update), state: () => ({ get: () => undefined, set: () => {} }), detached: () => {}, log: () => {} };
    const harness = driver.harness as unknown as { tickWatcher: (id: string, watcher: unknown) => void; watchedSessions: Set<string> };
    try {
      await driver.attach("s1", { cwd: dir });
      harness.watchedSessions.add("s1");
      appendFileSync(path, line({ step_index: 2, type: "USER_INPUT", content }));
      running.add("s1");
      harness.tickWatcher("s1", driver.harness.desktopWatchers.get("s1"));
      const starts = updates.filter((u) => u.sessionUpdate === "ls_turn" && u.state === "started");
      expect(starts).toEqual([{ sessionUpdate: "ls_turn", state: "started", ...(mode ? { mode } : {}) }]);
    } finally {
      stopWatchers(driver);
    }
  });

  it("knows a turn continues plan mode until the agent leaves it", () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-plan-mode-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 0, type: "PLANNER_RESPONSE", tool_calls: [{ id: "enter", name: "enter_plan_mode", args: { reason: "design first" } }] }) +
      line({ step_index: 1, type: "GENERIC", status: "DONE", content: "Plan mode is on." }) +
      line({ step_index: 2, type: "USER_INPUT", content: request("looks good") }));
    const tail = new TranscriptTail(path, newTranscriptParseState(), 0);
    tail.read(path);
    expect(antigravityTurnMode(tail.state)).toBe("plan");
    appendFileSync(path, line({ step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ id: "exit", name: "exit_plan_mode", args: { plan: "# Plan" } }] }) +
      line({ step_index: 4, type: "GENERIC", status: "DONE", content: "Plan mode is off." }));
    tail.read(path);
    expect(antigravityTurnMode(tail.state)).toBeUndefined();
  });

  it("corrects a turn seen starting before its message was written", async () => {
    dir = mkdtempSync(join(tmpdir(), "lsh-agy-mode-late-"));
    const path = join(dir, "transcript_full.jsonl");
    writeFileSync(path, line({ step_index: 0, type: "USER_INPUT", content: request("/swarm earlier work") }) + line({ step_index: 1, type: "PLANNER_RESPONSE", content: "done" }));
    const running = new Set<string>();
    const driver = desktopDriver({ s1: path }, { running });
    const updates: SessionUpdate[] = [];
    driver.harness.host = { update: (_a: string, _n: string, update: SessionUpdate) => updates.push(update), state: () => ({ get: () => undefined, set: () => {} }), detached: () => {}, log: () => {} };
    const harness = driver.harness as unknown as { tickWatcher: (id: string, watcher: unknown) => void; watchedSessions: Set<string> };
    try {
      await driver.attach("s1", { cwd: dir });
      harness.watchedSessions.add("s1");
      const watcher = driver.harness.desktopWatchers.get("s1");
      running.add("s1");
      harness.tickWatcher("s1", watcher);
      appendFileSync(path, line({ step_index: 2, type: "USER_INPUT", content: request("just a question") }));
      harness.tickWatcher("s1", watcher);
      expect(updates.filter((u) => u.sessionUpdate === "ls_turn")).toEqual([
        { sessionUpdate: "ls_turn", state: "started", mode: "swarm" },
        { sessionUpdate: "ls_turn", state: "started" },
      ]);
    } finally {
      stopWatchers(driver);
    }
  });
});
