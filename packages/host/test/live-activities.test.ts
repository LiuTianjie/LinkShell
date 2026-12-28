import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary, TerminalInfo } from "@linkshell/wire";
import { LiveActivityRelay } from "../src/live-activities.js";
import type { Subscriber } from "../src/hub.js";

const roots: string[] = [], relays: LiveActivityRelay[] = [];
afterEach(() => { relays.splice(0).forEach((relay) => relay.stop()); roots.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })); vi.restoreAllMocks(); vi.useRealTimers(); });
const first: SessionSummary = { id: "task-1", nativeId: "native-1", agent: "codex", cwd: "/test", state: "running", title: "Codex 正在检查", archived: false, createdAt: 1, updatedAt: 2, lastSeq: 1, pendingPermissions: 0 };

function setup(extra: { isSessionFocused?: (sessionId: string) => boolean } = {}) {
  let now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now);
  const directory = mkdtempSync(join(tmpdir(), "linkshell-live-activity-test-")); roots.push(directory);
  const path = join(directory, "live-activities.json");
  let sessions = [first];
  const subscribers = new Map<string, Set<Subscriber>>();
  const listeners = new Set<(summary: SessionSummary) => void>();
  const removedListeners = new Set<(sessionId: string) => void>();
  let terminals: TerminalInfo[] = [];
  const terminalListeners = new Set<(terminal: TerminalInfo, closed: boolean) => void>();
  const hub = {
    listSessions: () => ({ sessions }),
    async subscribe(id: string, _seq: number, subscriber: Subscriber) { const set = subscribers.get(id) ?? new Set<Subscriber>(); set.add(subscriber); subscribers.set(id, set); return { session: sessions.find((item) => item.id === id)!, startSeq: 0 }; },
    unsubscribe(id: string, subscriber: Subscriber) { subscribers.get(id)?.delete(subscriber); },
    onSummary(listener: (summary: SessionSummary) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onRemoved(listener: (sessionId: string) => void) { removedListeners.add(listener); return () => { removedListeners.delete(listener); }; },
  };
  const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ accepted: true }), { status: 200 }));
  const options = { path, hub, terminals: {
    list: () => terminals,
    onChange(listener: (terminal: TerminalInfo, closed: boolean) => void) { terminalListeners.add(listener); return () => { terminalListeners.delete(listener); }; },
  }, computerName: () => "Mac", isSessionFocused: extra.isSessionFocused, request, log: vi.fn() };
  const create = () => { const relay = new LiveActivityRelay(options); relays.push(relay); relay.start(); return relay; };
  const relay = create();
  const subscription = { activityId: "activity-1", computerKey: "computer-1", serviceUrl: "https://push.itool.tech", grant: "a".repeat(64), expiresAt: now + 60_000 };
  const body = () => JSON.parse(String(request.mock.calls.at(-1)![1]!.body));
  return { relay, hub, create, subscribers, subscription, request, body, path, advance: (ms: number) => { now += ms; },
    setSessions: (next: SessionSummary[]) => { sessions = next; for (const listener of listeners) for (const session of next) listener(session); },
    removeSession: (sessionId: string) => { sessions = sessions.filter((session) => session.id !== sessionId); for (const listener of removedListeners) listener(sessionId); },
    setTerminal: (terminal: TerminalInfo, closed = false) => {
      terminals = [...terminals.filter((item) => item.id !== terminal.id), ...(closed ? [] : [terminal])];
      for (const listener of terminalListeners) listener(terminal, closed);
    },
  };
}

describe("Host-owned Live Activity updates", () => {
  it.each(["codex", "claude", "gemini", "antigravity", "copilot", "grok", "opencode", "cursor", "custom-acp"])("delivers %s transitions through the same relay contract", async (agent) => {
    const s = setup();
    const task = { ...first, agent };
    s.setSessions([task]); s.relay.subscribe(s.subscription); await s.relay.flush();
    expect(s.body().contentState).toMatchObject({ agent, phase: "running" });
    for (const [state, phase] of [["waiting", "waiting_for_approval"], ["error", "failed"], ["idle", "completed"]] as const) {
      // Restore a running turn before each independently observable transition.
      s.setSessions([task]); await s.relay.flush();
      s.setSessions([{ ...task, state }]); await s.relay.flush();
      expect(s.body().notice.task).toMatchObject({ id: task.id, agent, phase });
      expect(s.body().contentState.deepLink).toContain("computer=computer-1&session=task-1");
    }
    expect(s.body().event).toBe("end");
  });

  it("keeps observing after the phone disconnects and switches all content to the newest agent", async () => {
    const s = setup();
    const phone: Subscriber = { event() {} }; await s.hub.subscribe(first.id, 0, phone);
    s.relay.subscribe(s.subscription); await s.relay.flush();
    s.hub.unsubscribe(first.id, phone);
    expect(s.subscribers.get(first.id)?.size).toBe(1);
    s.setSessions([first, { ...first, id: "task-2", nativeId: "native-2", agent: "claude", title: "Claude 有了新进展", updatedAt: 3 }]);
    await s.relay.flush();
    expect(s.body().contentState).toMatchObject({ agents: ["claude", "codex"], title: "Claude 有了新进展", agent: "claude" });
    expect(s.body().contentState.deepLink).toContain("computer=computer-1&session=task-2");
    expect(statSync(s.path).mode & 0o777).toBe(0o600);
  });

  it("restores registrations across host restarts and sends end when all work finishes", async () => {
    const s = setup(); s.relay.subscribe(s.subscription); await s.relay.flush();
    const before = s.body().sequence; s.relay.stop();
    const restarted = s.create(); await restarted.flush();
    expect(s.body().sequence).toBeGreaterThan(before);
    s.setSessions([]); await restarted.flush();
    expect(s.body().event).toBe("end");
    expect(JSON.parse(readFileSync(s.path, "utf8"))).toEqual([]);
    expect(s.subscribers.get(first.id)?.size).toBe(0);
  });

  it("retries only the latest snapshot after an uncertain response", async () => {
    const s = setup(); s.request.mockRejectedValueOnce(new Error("timeout"));
    s.relay.subscribe(s.subscription); await s.relay.flush();
    const before = s.body().sequence;
    s.setSessions([{ ...first, title: "最新结果" }]);
    await s.relay.flush(); expect(s.request).toHaveBeenCalledTimes(1);
    s.advance(5000); await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(2);
    expect(s.body().contentState.title).toBe("最新结果");
    expect(s.body().sequence).toBeGreaterThan(before);
  });

  it("rejects arbitrary delivery URLs and retires expired grants", async () => {
    const s = setup();
    expect(() => s.relay.subscribe({ ...s.subscription, serviceUrl: "https://elsewhere.example" })).toThrow();
    expect(() => s.relay.subscribe({ ...s.subscription, expiresAt: Date.now() - 1 })).toThrow();
    s.relay.subscribe(s.subscription); s.advance(60_001); await s.relay.flush();
    expect(s.request).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(s.path, "utf8"))).toEqual([]);
  });

  it.each([400, 422, 503])("keeps a registration after HTTP %i and recovers without the phone", async (status) => {
    const s = setup(); s.request.mockResolvedValueOnce(new Response(null, { status }));
    s.relay.subscribe(s.subscription); await s.relay.flush();
    expect(JSON.parse(readFileSync(s.path, "utf8"))).toHaveLength(1);
    s.advance(5000); await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(s.path, "utf8"))).toHaveLength(1);
  });

  it("alerts for a new question once, keeping its identity through delivery retries", async () => {
    const s = setup(); s.relay.subscribe(s.subscription); await s.relay.flush();
    const waiting = { ...first, asyncQuestions: [{ id: "question-1", title: "先测哪一个？", options: ["锁屏", "灵动岛"] }] };
    s.setSessions([waiting]); s.request.mockRejectedValueOnce(new Error("response lost"));
    await s.relay.flush();
    const notice = s.body().notice;
    expect(notice.task).toMatchObject({ id: first.id, phase: "waiting_for_input" });
    expect(s.body().contentState.noticeId).toBe(notice.id);
    s.advance(5000); await s.relay.flush();
    expect(s.body().notice.id).toBe(notice.id);
    s.setSessions([{ ...waiting, updatedAt: 300 }]); await s.relay.flush();
    expect(s.body().notice).toBeNull();
    expect(s.body().contentState.noticeId).toBe(notice.id);
    s.setSessions([{ ...waiting, asyncQuestions: [{ ...waiting.asyncQuestions[0]!, id: "question-2" }] }]);
    await s.relay.flush(); expect(s.body().notice.id).not.toBe(notice.id);
  });

  it("announces completion while another agent keeps working, then returns to current progress", async () => {
    const s = setup(); s.relay.subscribe(s.subscription); await s.relay.flush();
    s.setSessions([{ ...first, state: "idle", preview: "构建通过", updatedAt: 4 }, { ...first, id: "other", title: "另一个任务", updatedAt: 5 }]);
    await s.relay.flush();
    expect(s.body()).toMatchObject({ event: "update", notice: { task: { id: first.id, phase: "completed" } }, contentState: { phase: "completed", subtitle: "构建通过", runningCount: 1 } });
    await s.relay.flush();
    expect(s.body()).toMatchObject({ notice: null, contentState: { title: "另一个任务", phase: "running" } });
  });

  it("does not alert for historical discovery, and drops questions already answered before delivery", async () => {
    const s = setup(); s.relay.subscribe(s.subscription); await s.relay.flush();
    s.setSessions([first, { ...first, id: "historic", state: "waiting" }]); await s.relay.flush();
    expect(s.body().notice).toBeNull();
    s.setSessions([{ ...first, state: "waiting" }]);
    s.setSessions([first]); await s.relay.flush();
    expect(s.body().notice).toBeNull();
  });

  it("immediately drops a removed session and its pending error without replacing other work", async () => {
    vi.useFakeTimers();
    const s = setup();
    const other = { ...first, id: "other", nativeId: "other-native", title: "另一个任务", updatedAt: 3 };
    s.setSessions([first, other]); s.relay.subscribe(s.subscription);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.subscribers.get(first.id)?.size).toBe(1);

    s.setSessions([{ ...first, state: "error", updatedAt: 4 }, other]);
    s.removeSession(first.id);
    expect(s.subscribers.get(first.id)?.size).toBe(0);
    expect(JSON.parse(readFileSync(s.path, "utf8"))[0].notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.request).toHaveBeenCalledTimes(2);
    expect(s.body()).toMatchObject({ event: "update", notice: null, contentState: { title: "另一个任务", phase: "running", failedCount: 0 } });
    expect(s.body().contentState.tasks.map((task: { id: string }) => task.id)).toEqual([other.id]);

    s.removeSession(other.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.body()).toMatchObject({ event: "end", notice: null });
    expect(JSON.parse(readFileSync(s.path, "utf8"))).toEqual([]);
  });

  it("restores a pending transition and expires alerts that are no longer timely", async () => {
    const s = setup(); s.relay.subscribe({ ...s.subscription, expiresAt: Date.now() + 600_000 }); await s.relay.flush();
    s.setSessions([{ ...first, state: "error", updatedAt: 8 }]); s.relay.stop();
    const restarted = s.create(); await restarted.flush();
    expect(s.body().notice.task.phase).toBe("failed");
    s.setSessions([first]); s.setSessions([{ ...first, state: "error", updatedAt: 9 }]);
    s.advance(180_001); await restarted.flush();
    expect(s.body().notice).toBeNull();
  });

  it.each(["removed", "archived", "idle"] as const)("drops a persisted error reconciled to %s before the relay restarts", async (state) => {
    const s = setup(); s.relay.subscribe(s.subscription); await s.relay.flush();
    s.setSessions([{ ...first, state: "error", updatedAt: 8 }]);
    expect(JSON.parse(readFileSync(s.path, "utf8"))[0].notices).toHaveLength(1);
    s.relay.stop();

    const other = { ...first, id: "other", nativeId: "other-native", title: "另一个任务", updatedAt: 9 };
    s.setSessions(state === "removed" ? [other] : [other, { ...first, state: state === "idle" ? "idle" : "error", archived: state === "archived" }]);
    const restarted = s.create(); await restarted.flush();
    expect(s.body()).toMatchObject({ event: "update", notice: null, contentState: { title: "另一个任务", phase: "running", failedCount: 0 } });
    expect(s.body().contentState.tasks.map((task: { id: string }) => task.id)).toEqual([other.id]);
    expect(JSON.parse(readFileSync(s.path, "utf8"))[0].notices).toEqual([]);
  });

  it("announces terminal results without treating a closed terminal as a completed command", async () => {
    const s = setup(); s.relay.subscribe(s.subscription); await s.relay.flush();
    const terminal: TerminalInfo = { id: "term-1", title: "pnpm", command: "pnpm test", cwd: "/test", cols: 80, rows: 24, createdAt: 1, activeAt: 2 };
    s.setTerminal(terminal);
    s.setTerminal({ ...terminal, exitCode: 1, activeAt: 3 }); await s.relay.flush();
    expect(s.body().notice.task).toMatchObject({ kind: "terminal", phase: "failed" });
    s.setTerminal(terminal); s.setTerminal({ ...terminal, exitCode: 0 }, true); await s.relay.flush();
    expect(s.body().notice).toBeNull();
  });

  it("retains pending notices when the phone renews during an in-flight update", async () => {
    const s = setup(); s.relay.subscribe(s.subscription); await s.relay.flush();
    s.setSessions([{ ...first, state: "waiting" }]);
    let finish!: (value: Response) => void;
    s.request.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const pending = s.relay.flush();
    const noticeId = s.body().notice.id;
    s.relay.subscribe(s.subscription);
    finish(new Response(null, { status: 200 })); await pending;
    await s.relay.flush(); expect(s.body().notice.id).toBe(noticeId);
  });

  it("triggers push-to-start ONLY for urgent waiting/error transitions and always includes computerName", async () => {
    const s = setup();
    const ptsGrant = "b".repeat(64);
    s.relay.registerPushToStart({
      deviceId: "ios-phone-1",
      pushToStartToken: "fe".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: ptsGrant,
      expiresAt: Date.now() + 3_600_000,
      computerKey: "computer-1",
    });

    // Routine running, starting, and completed transitions NEVER trigger push-to-start.
    s.setSessions([{ ...first, id: "task-run", state: "unknown", updatedAt: 10 }]);
    await s.relay.flush();
    s.setSessions([{ ...first, id: "task-run", state: "running", updatedAt: 11 }]);
    await s.relay.flush();
    s.setSessions([{ ...first, id: "task-run", state: "idle", updatedAt: 12 }]);
    await s.relay.flush();
    expect(s.request).not.toHaveBeenCalled();

    // Actionable waiting transition triggers push-to-start with computerName.
    s.setSessions([{
      ...first,
      id: "task-run",
      state: "waiting",
      pendingPermissions: 1,
      permission: { requestId: "req-1", title: "Run build?", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }] },
      updatedAt: 13,
    }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.request.mock.calls[0]![0]).toBe("https://push.itool.tech/v1/activities/start");
    expect(s.body()).toMatchObject({
      deviceId: "ios-phone-1",
      computerKey: "computer-1",
      computerName: "Mac",
      phase: "waiting_for_approval",
    });
  });

  it("enforces per-(deviceId, computerKey) push-to-start cooldown across restarts and resets after foreground lifecycle ends", async () => {
    const s = setup();
    const ptsGrant = "c".repeat(64);
    s.relay.registerPushToStart({
      deviceId: "ios-phone-1",
      pushToStartToken: "fe".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: ptsGrant,
      expiresAt: Date.now() + 24 * 3_600_000,
      computerKey: "computer-1",
    });

    // First urgent transition triggers push-to-start and starts 15m cooldown.
    s.setSessions([{ ...first, state: "waiting", updatedAt: 20 }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(1);

    // Subsequent urgent error transition within cooldown does NOT fire another push-to-start.
    s.advance(60_000);
    s.setSessions([{ ...first, state: "error", updatedAt: 21 }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(1);

    // Cooldown survives Host restart.
    s.relay.stop();
    const restarted = s.create();
    s.advance(60_000);
    s.setSessions([{ ...first, state: "waiting", updatedAt: 22 }]);
    await restarted.flush();
    expect(s.request).toHaveBeenCalledTimes(1);

    // Foreground subscribe + unsubscribe resets cooldown cleanly.
    restarted.subscribe({ ...s.subscription, activityId: "act-fg-1", deviceId: "ios-phone-1", expiresAt: Date.now() + 3_600_000 });
    await restarted.unsubscribe("act-fg-1");
    s.request.mockClear();

    s.setSessions([{ ...first, state: "error", updatedAt: 23 }]);
    await restarted.flush();
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.request.mock.calls[0]![0]).toBe("https://push.itool.tech/v1/activities/start");
    expect(s.body()).toMatchObject({ phase: "failed", computerName: "Mac" });

    // Without foreground registration, cooldown expires naturally after 15 minutes.
    s.advance(15 * 60_000 + 1);
    s.setSessions([{ ...first, state: "waiting", updatedAt: 24 }]);
    await restarted.flush();
    expect(s.request).toHaveBeenCalledTimes(2);
  });

  it("deduplicates subscribed activityIds per (deviceId, computerKey), retires superseded ones with end, and preserves multi-device cards", async () => {
    const s = setup();
    const grant1 = "1".repeat(64);
    const grant2 = "2".repeat(64);
    const grantIpad = "3".repeat(64);

    // iPhone subscribes act-old for computer-1.
    s.relay.subscribe({
      activityId: "act-old",
      computerKey: "computer-1",
      deviceId: "ios-iphone",
      serviceUrl: "https://push.itool.tech",
      grant: grant1,
      expiresAt: Date.now() + 60_000,
    });
    // iPad subscribes act-ipad for computer-1 (different deviceId -> must NOT be retired!).
    s.relay.subscribe({
      activityId: "act-ipad",
      computerKey: "computer-1",
      deviceId: "ios-ipad",
      serviceUrl: "https://push.itool.tech",
      grant: grantIpad,
      expiresAt: Date.now() + 60_000,
    });
    await s.relay.flush();
    s.request.mockClear();

    // iPhone registers replacement act-new for computer-1 -> act-old must be retired with event:end!
    s.relay.subscribe({
      activityId: "act-new",
      computerKey: "computer-1",
      deviceId: "ios-iphone",
      serviceUrl: "https://push.itool.tech",
      grant: grant2,
      expiresAt: Date.now() + 60_000,
    });
    s.setSessions([{ ...first, title: "Codex 新进展", updatedAt: 3 }]);
    await Promise.resolve();
    await s.relay.flush();

    const calls = s.request.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }));
    expect(calls).toContainEqual(expect.objectContaining({
      url: "https://push.itool.tech/v1/activities/act-old/events",
      method: "POST",
      body: expect.objectContaining({ event: "end" }),
    }));
    // Only act-new and act-ipad remain active on disk and receive updates (act-old is gone).
    const persisted = JSON.parse(readFileSync(s.path, "utf8")) as Array<{ activityId: string }>;
    expect(persisted.map((item) => item.activityId).sort()).toEqual(["act-ipad", "act-new"]);
    const updateUrls = calls.filter((c) => c.body?.event === "update").map((c) => c.url).sort();
    expect(updateUrls).toEqual([
      "https://push.itool.tech/v1/activities/act-ipad/events",
      "https://push.itool.tech/v1/activities/act-new/events",
    ]);
  });

  it("falls back to DELETE when retiring a superseded legacy subscription gets HTTP 429", async () => {
    const s = setup();
    s.relay.subscribe({
      activityId: "legacy-1",
      computerKey: "computer-1",
      serviceUrl: "https://push.itool.tech",
      grant: "4".repeat(64),
      expiresAt: Date.now() + 60_000,
    });
    s.request.mockClear();
    s.request.mockResolvedValueOnce(new Response(JSON.stringify({ error: "coalesce_updates" }), { status: 429 }));

    s.relay.subscribe({
      activityId: "legacy-2",
      computerKey: "computer-1",
      serviceUrl: "https://push.itool.tech",
      grant: "5".repeat(64),
      expiresAt: Date.now() + 60_000,
    });
    await vi.waitFor(() => {
      expect(s.request.mock.calls.some(([url, init]) =>
        String(url).endsWith("/v1/activities/legacy-1") && init?.method === "DELETE",
      )).toBe(true);
    });
    const persisted = JSON.parse(readFileSync(s.path, "utf8")) as Array<{ activityId: string }>;
    expect(persisted.map((item) => item.activityId)).toEqual(["legacy-2"]);
  });

  it("flushes immediately when a waiting question is answered on the computer, skips unchanged heartbeats, and honors 429 Retry-After", async () => {
    vi.useFakeTimers();
    const s = setup();
    s.relay.subscribe(s.subscription);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.request).toHaveBeenCalledTimes(1);

    // Unchanged 60s heartbeats do NOT burn APNs budget with duplicate payloads.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(s.request).toHaveBeenCalledTimes(1);

    // Question arrives -> immediate flush with notice.
    const waiting: SessionSummary = {
      ...first,
      state: "waiting",
      asyncQuestions: [{ id: "q-1", title: "是否继续发布？", options: ["继续", "暂停"] }],
      updatedAt: 10,
    };
    s.setSessions([waiting]);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.request).toHaveBeenCalledTimes(2);
    expect(s.body()).toMatchObject({ event: "update", contentState: { phase: "waiting_for_input" } });

    // Question answered on computer -> session returns to running -> MUST flush at 0ms, not wait 5s!
    s.request.mockResolvedValueOnce(new Response(JSON.stringify({ error: "coalesce_updates" }), { status: 429, headers: { "retry-after": "1" } }));
    s.setSessions([{ ...first, state: "running", asyncQuestions: [], updatedAt: 11 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.request).toHaveBeenCalledTimes(3);
    expect(s.body()).toMatchObject({ event: "update", notice: null, contentState: { phase: "running", waitingCount: 0 } });

    // HTTP 429 with Retry-After: 1 retries in ~1150ms (NOT 5000ms backoff!) and delivers cleanly.
    s.advance(1200);
    await vi.advanceTimersByTimeAsync(1200);
    expect(s.request).toHaveBeenCalledTimes(4);
    expect(s.body()).toMatchObject({ event: "update", notice: null, contentState: { phase: "running", waitingCount: 0 } });
  });

  it("keeps desktop sessions watched for push-to-start-only devices and drops pendingStart if answered before delivery", async () => {
    const s = setup();
    s.relay.registerPushToStart({
      deviceId: "ios-pts-only",
      pushToStartToken: "fe".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: "9".repeat(64),
      expiresAt: Date.now() + 3_600_000,
      computerKey: "computer-1",
    });
    // Registering push-to-start immediately subscribes running sessions so desktop answers are tracked live.
    await Promise.resolve();
    expect(s.subscribers.get(first.id)?.size).toBe(1);

    // Waiting then immediately answered before flush -> cancels pendingStart so no stale card is sent.
    s.setSessions([{ ...first, state: "waiting", asyncQuestions: [{ id: "q-fast", title: "快速回答", options: ["好"] }], updatedAt: 5 }]);
    s.setSessions([{ ...first, state: "running", asyncQuestions: [], updatedAt: 6 }]);
    await s.relay.flush();
    expect(s.request).not.toHaveBeenCalled();
  });

  it("fixes N1 end-vs-start race: excludes ending registrations from hasForegroundFor and reconciles waiting sessions immediately on 2xx end", async () => {
    const s = setup();
    const ptsGrant = "d".repeat(64);
    s.relay.registerPushToStart({
      deviceId: "ios-n1",
      pushToStartToken: "fe".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: ptsGrant,
      expiresAt: Date.now() + 24 * 3_600_000,
      computerKey: "computer-1",
    });
    s.relay.subscribe({
      ...s.subscription,
      activityId: "act-ending",
      deviceId: "ios-n1",
      expiresAt: Date.now() + 3_600_000,
    });
    await s.relay.flush();
    s.request.mockClear();

    // Task 1 finishes -> flush starts sending event:"end" and holds it in flight.
    let finishEnd!: (response: Response) => void;
    s.request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishEnd = resolve; }));
    s.setSessions([{ ...first, state: "idle", updatedAt: 10 }]);
    const endFlush = s.relay.flush();

    // Registration MUST be in "ending" state while the end request is in flight.
    expect(s.relay.getDiagnostics().registrations).toEqual([
      expect.objectContaining({ activityId: "act-ending", state: "ending" }),
    ]);

    // While `end` is in flight, a second session hits waiting_for_approval!
    // Because ending registrations are excluded from hasForegroundFor, pendingStart MUST be queued.
    const urgentTask: SessionSummary = {
      ...first,
      id: "task-urgent",
      nativeId: "native-urgent",
      state: "waiting",
      pendingPermissions: 1,
      permission: { requestId: "req-n1", title: "允许部署？", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }] },
      updatedAt: 11,
    };
    s.setSessions([{ ...first, state: "idle", updatedAt: 10 }, urgentTask]);
    expect(s.relay.getDiagnostics().pushToStart[0]?.hasPendingStart).toBe(true);

    // Complete the in-flight `end` with 200 OK -> post-retire reconciliation & startSends MUST immediately fire push-to-start!
    finishEnd(new Response(JSON.stringify({ accepted: true }), { status: 200 }));
    await endFlush;

    const calls = s.request.mock.calls.map(([url, init]) => ({
      url: String(url),
      body: JSON.parse(String(init?.body)),
    }));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: "https://push.itool.tech/v1/activities/act-ending/events",
      body: { event: "end" },
    });
    expect(calls[1]).toMatchObject({
      url: "https://push.itool.tech/v1/activities/start",
      body: { deviceId: "ios-n1", computerKey: "computer-1", phase: "waiting_for_approval" },
    });
    expect(s.relay.getDiagnostics().registrations).toEqual([]);
    expect(s.relay.getDiagnostics().pushToStart[0]?.ptsState).toBe("starting_pending_subscribe");
  });

  it("reconciles waiting sessions immediately when an active registration retires with HTTP 410", async () => {
    const s = setup();
    s.relay.registerPushToStart({
      deviceId: "ios-410",
      pushToStartToken: "ab".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: "e".repeat(64),
      expiresAt: Date.now() + 24 * 3_600_000,
      computerKey: "computer-1",
    });
    s.relay.subscribe({
      ...s.subscription,
      activityId: "act-dead",
      deviceId: "ios-410",
      expiresAt: Date.now() + 3_600_000,
    });
    await s.relay.flush();
    s.request.mockClear();

    // Update for a waiting session gets 410 (token expired/revoked on APNs).
    s.request.mockResolvedValueOnce(new Response(null, { status: 410 }));
    s.setSessions([{
      ...first,
      state: "waiting",
      pendingPermissions: 1,
      permission: { requestId: "req-410", title: "确认操作", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }] },
      updatedAt: 20,
    }]);
    await s.relay.flush();

    // Post-retire reconciliation MUST see the waiting session and immediately fire push-to-start.
    expect(s.request).toHaveBeenCalledTimes(2);
    expect(s.request.mock.calls[0]![0]).toBe("https://push.itool.tech/v1/activities/act-dead/events");
    expect(s.request.mock.calls[1]![0]).toBe("https://push.itool.tech/v1/activities/start");
    expect(s.body()).toMatchObject({ deviceId: "ios-410", phase: "waiting_for_approval" });
  });

  it("applies 90s subscribe-pending deadline and exponential 2m->4m->8m->15m orphan backoff, with 60s escalation bypass and clean-end strike reset", async () => {
    const s = setup();
    s.relay.registerPushToStart({
      deviceId: "ios-fsm",
      pushToStartToken: "cd".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: "f".repeat(64),
      expiresAt: Date.now() + 24 * 3_600_000,
      computerKey: "computer-1",
    });

    // Strike 1 start at t=0 -> starting_pending_subscribe for 90s.
    s.setSessions([{
      ...first,
      state: "error",
      updatedAt: 10,
    }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "starting_pending_subscribe",
      orphanStrikes: 0,
    });

    // At +60s (< 90s deadline), still pending subscribe -> suppressed.
    s.advance(60_000);
    s.setSessions([{ ...first, state: "running", updatedAt: 11 }]);
    s.setSessions([{ ...first, state: "error", updatedAt: 12 }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(1);

    // At +90s without subscribe -> transitions to orphan_backoff (strike 1 = 2m = 120s).
    s.advance(30_000);
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "orphan_backoff",
      orphanStrikes: 1,
    });

    // Within 2m backoff, non-escalating same-phase error is blocked.
    s.advance(119_000);
    s.setSessions([{ ...first, state: "running", updatedAt: 13 }]);
    s.setSessions([{ ...first, state: "error", updatedAt: 14 }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(1);

    // At exactly 2m after deadline -> backoff expires, eligible again -> Start 2 fires!
    s.advance(1_000);
    s.setSessions([{ ...first, state: "running", updatedAt: 15 }]);
    s.setSessions([{ ...first, state: "error", updatedAt: 16 }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(2);

    // Strike 2: 90s timeout -> 4m (240s) backoff!
    s.advance(90_000);
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "orphan_backoff",
      orphanStrikes: 2,
    });
    // Still blocked at +3m59s.
    s.advance(239_000);
    s.setSessions([{ ...first, state: "running", updatedAt: 17 }]);
    s.setSessions([{ ...first, state: "error", updatedAt: 18 }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(2);

    // Phase escalation (failed -> waiting_for_approval) after 60s anti-spam floor bypasses backoff!
    s.setSessions([{
      ...first,
      state: "waiting",
      pendingPermissions: 1,
      permission: { requestId: "req-escalate-1", title: "需要批准", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }] },
      updatedAt: 19,
    }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(3);
    expect(s.body()).toMatchObject({ phase: "waiting_for_approval" });

    // Strike 3: 90s timeout -> 8m (480s) backoff; new distinct requestId after 60s bypasses!
    s.advance(90_000);
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "orphan_backoff",
      orphanStrikes: 3,
    });
    s.setSessions([{
      ...first,
      state: "waiting",
      pendingPermissions: 1,
      permission: { requestId: "req-escalate-2", title: "新的批准请求", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }] },
      updatedAt: 20,
    }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(4);

    // Strike 4: 90s timeout -> capped at 15m (900s), never exceeds 15m!
    s.advance(90_000);
    const strike4Diag = s.relay.getDiagnostics().pushToStart[0]!;
    expect(strike4Diag.ptsState).toBe("orphan_backoff");
    expect(strike4Diag.orphanStrikes).toBe(4);
    expect(strike4Diag.backoffUntil! - Date.now()).toBe(15 * 60_000);

    // Clean foreground subscribe + normal completion end resets orphanStrikes to 0 immediately.
    s.relay.subscribe({
      ...s.subscription,
      activityId: "act-clean",
      deviceId: "ios-fsm",
      expiresAt: Date.now() + 3_600_000,
    });
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "idle",
      orphanStrikes: 0,
    });
    s.setSessions([{ ...first, state: "idle", updatedAt: 21 }]);
    await s.relay.flush();
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "idle",
      orphanStrikes: 0,
    });
  });

  it("exposes non-secret getDiagnostics() snapshot with zero tokens or grants", () => {
    const s = setup();
    const regGrant = "a1".repeat(32);
    const ptsGrant = "b2".repeat(32);
    const ptsToken = "deadbeef".repeat(8);
    s.relay.subscribe({
      ...s.subscription,
      activityId: "act-diag-1",
      deviceId: "ios-diag",
      grant: regGrant,
      expiresAt: Date.now() + 60_000,
    });
    s.relay.registerPushToStart({
      deviceId: "ios-diag",
      pushToStartToken: ptsToken,
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: ptsGrant,
      expiresAt: Date.now() + 3_600_000,
      computerKey: "computer-1",
    });

    const diag = s.relay.getDiagnostics();
    const serialized = JSON.stringify(diag);
    expect(serialized).not.toContain(regGrant);
    expect(serialized).not.toContain(ptsGrant);
    expect(serialized).not.toContain(ptsToken);
    expect(diag).toMatchObject({
      serviceUrl: "https://push.itool.tech",
      stopped: false,
      registrations: [expect.objectContaining({ activityId: "act-diag-1", state: "active", deviceId: "ios-diag" })],
      pushToStart: [expect.objectContaining({ deviceId: "ios-diag", ptsState: "idle", orphanStrikes: 0 })],
    });
  });

  it("forwards desktop-answered updates and ends via /v1/push-to-start/:deviceId/events without foreground subscribe", async () => {
    const s = setup();
    const ptsGrant = "c3".repeat(32);
    s.relay.registerPushToStart({
      deviceId: "ios-pts-clear",
      pushToStartToken: "de".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: ptsGrant,
      expiresAt: Date.now() + 24 * 3_600_000,
      computerKey: "computer-1",
    });

    // 1. Antigravity asks a question while iPhone app is suspended -> push-to-start fires.
    s.request.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    s.setSessions([{
      ...first,
      agent: "antigravity",
      state: "waiting",
      pendingPermissions: 1,
      permission: {
        requestId: "agy-ask:1:54",
        title: "请确认实现方案",
        options: [{ optionId: "submit", name: "提交", kind: "allow_once" }],
        questions: [{ id: "q_0", text: "是否继续？", kind: "choice", options: [{ value: "yes", label: "继续" }] }],
      },
      updatedAt: 10,
    }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.request.mock.calls[0]![0]).toBe("https://push.itool.tech/v1/activities/start");
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "starting_pending_subscribe",
      ptsActivityActive: true,
    });

    // 2. User answers on Mac 2 minutes later (even after the 90s subscribe deadline elapsed!).
    //    Host MUST still clear the waiting card via /v1/push-to-start/:deviceId/events.
    s.advance(120_000);
    s.request.mockResolvedValueOnce(
      new Response(JSON.stringify({ accepted: true, delivered: true, activityId: "ACT-PTS-1" }), { status: 200 }),
    );
    s.setSessions([{
      ...first,
      agent: "antigravity",
      state: "running",
      pendingPermissions: 0,
      permission: undefined,
      updatedAt: 11,
    }]);
    await s.relay.flush();

    expect(s.request).toHaveBeenCalledTimes(2);
    expect(s.request.mock.calls[1]![0]).toBe("https://push.itool.tech/v1/push-to-start/ios-pts-clear/events");
    expect(s.request.mock.calls[1]![1]?.headers).toMatchObject({ Authorization: `Bearer ${ptsGrant}` });
    expect(JSON.parse(String(s.request.mock.calls[1]![1]?.body))).toMatchObject({
      computerKey: "computer-1",
      event: "update",
      contentState: { phase: "running", waitingCount: 0, runningCount: 1 },
    });
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "idle",
      orphanStrikes: 0,
      ptsActivityActive: true,
      ptsActivityBound: true,
    });

    // 3. Antigravity finishes turn -> Host sends `end` via push-to-start bridge and retires cleanly.
    s.request.mockResolvedValueOnce(
      new Response(JSON.stringify({ accepted: true, delivered: true, activityId: "ACT-PTS-1", ended: true }), { status: 200 }),
    );
    s.setSessions([{
      ...first,
      agent: "antigravity",
      state: "idle",
      pendingPermissions: 0,
      permission: undefined,
      updatedAt: 12,
    }]);
    await s.relay.flush();

    expect(s.request).toHaveBeenCalledTimes(3);
    expect(s.request.mock.calls[2]![0]).toBe("https://push.itool.tech/v1/push-to-start/ios-pts-clear/events");
    expect(JSON.parse(String(s.request.mock.calls[2]![1]?.body))).toMatchObject({
      computerKey: "computer-1",
      event: "end",
      contentState: { phase: "completed" },
    });
    expect(s.relay.getDiagnostics().pushToStart[0]).toMatchObject({
      ptsState: "idle",
      orphanStrikes: 0,
    });
    expect(s.relay.getDiagnostics().pushToStart[0]?.ptsActivityActive).toBeUndefined();
  });

  it("clears a push-to-start card immediately if answered while /v1/activities/start is in flight, and handles 404/foreground handoff cleanly", async () => {
    const s = setup();
    s.relay.registerPushToStart({
      deviceId: "ios-race-host",
      pushToStartToken: "ef".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: "d4".repeat(32),
      expiresAt: Date.now() + 24 * 3_600_000,
      computerKey: "computer-1",
    });

    let finishStart!: (res: Response) => void;
    s.request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishStart = resolve; }));
    s.setSessions([{
      ...first,
      state: "waiting",
      pendingPermissions: 1,
      permission: { requestId: "req-race", title: "是否执行？", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }] },
      updatedAt: 10,
    }]);
    const flushPromise = s.relay.flush();
    // Phase 1 awaits Promise.allSettled before Phase 3 invokes /v1/activities/start.
    await Promise.resolve();
    await Promise.resolve();

    // User answers on desktop BEFORE /v1/activities/start resolves!
    s.setSessions([{ ...first, state: "idle", pendingPermissions: 0, permission: undefined, updatedAt: 11 }]);
    s.request.mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true, queued: true }), { status: 202 }));
    finishStart(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await flushPromise;

    // Immediate follow-up flush (0ms) fires `/v1/push-to-start/ios-race-host/events` with `end`.
    await vi.waitFor(() => expect(s.request).toHaveBeenCalledTimes(2));
    expect(s.request.mock.calls[1]![0]).toBe("https://push.itool.tech/v1/push-to-start/ios-race-host/events");
    expect(JSON.parse(String(s.request.mock.calls[1]![1]?.body))).toMatchObject({
      computerKey: "computer-1",
      event: "end",
    });

    // Legacy push server returning 404 on /events cleanly stops forwarding without retry loop.
    s.request.mockClear();
    s.advance(15 * 60_000);
    s.request
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "not_found" }), { status: 404 }));
    s.setSessions([{
      ...first,
      state: "waiting",
      pendingPermissions: 1,
      permission: { requestId: "req-404", title: "确认？", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }] },
      updatedAt: 12,
    }]);
    await s.relay.flush();
    s.setSessions([{ ...first, state: "running", pendingPermissions: 0, permission: undefined, updatedAt: 13 }]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(2);
    expect(s.relay.getDiagnostics().pushToStart[0]?.ptsActivityActive).toBeUndefined();
  });

  it("attaches a notice alert when /v1/activities/start is suppressed by active_activity_exists and sends subsequent bound urgent transitions directly with fallback on idle", async () => {
    const s = setup();
    const ptsGrant = "e5".repeat(32);
    s.relay.registerPushToStart({
      deviceId: "ios-multi-alert",
      pushToStartToken: "ab".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: ptsGrant,
      expiresAt: Date.now() + 24 * 3_600_000,
      computerKey: "computer-1",
    });

    const codexRunning: SessionSummary = { ...first, id: "codex-1", agent: "codex", state: "running", title: "检查电路", updatedAt: 50 };
    const agyWaiting: SessionSummary = {
      ...first,
      id: "agy-1",
      agent: "antigravity",
      state: "waiting",
      title: "需要确认",
      updatedAt: 20,
      pendingPermissions: 1,
      permission: {
        requestId: "agy-q-1",
        title: "是否继续？",
        options: [{ optionId: "submit", name: "提交", kind: "allow_once" }],
        questions: [{ id: "q1", text: "选择", kind: "choice", options: [{ value: "yes", label: "继续" }] }],
      },
    };

    // 1. /start is suppressed because an activity is already bound on push.itool.tech ->
    //    follow-up /events MUST carry a non-null `notice` (so APNs expands Dynamic Island with alert)
    //    and feature agyWaiting ahead of the newer codexRunning session with its action button.
    s.request
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, suppressed: "active_activity_exists" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true, delivered: true, activityId: "ACT-EXISTING" }), { status: 200 }));
    s.setSessions([codexRunning, agyWaiting]);
    await s.relay.flush();
    await vi.waitFor(() => expect(s.request).toHaveBeenCalledTimes(2));

    expect(s.request.mock.calls[0]![0]).toBe("https://push.itool.tech/v1/activities/start");
    expect(s.request.mock.calls[1]![0]).toBe("https://push.itool.tech/v1/push-to-start/ios-multi-alert/events");
    const firstEventBody = JSON.parse(String(s.request.mock.calls[1]![1]?.body));
    expect(firstEventBody).toMatchObject({
      computerKey: "computer-1",
      event: "update",
      notice: { task: { id: "agy-1", phase: "waiting_for_input" } },
      contentState: {
        agent: "antigravity",
        phase: "waiting_for_input",
        waitingCount: 1,
        runningCount: 1,
        actions: [expect.objectContaining({ label: "继续" })],
      },
    });

    // 2. Now ptsActivityBound is true: a second urgent request goes DIRECTLY to /events with a notice
    //    (skipping a redundant /start round-trip).
    s.request.mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true, delivered: true, activityId: "ACT-EXISTING" }), { status: 200 }));
    s.setSessions([
      { ...codexRunning, updatedAt: 90 },
      { ...agyWaiting, updatedAt: 80, permission: { ...agyWaiting.permission!, requestId: "agy-q-2", title: "第二问" } },
    ]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(3);
    expect(s.request.mock.calls[2]![0]).toBe("https://push.itool.tech/v1/push-to-start/ios-multi-alert/events");
    expect(JSON.parse(String(s.request.mock.calls[2]![1]?.body))).toMatchObject({
      notice: { task: { id: "agy-1", phase: "waiting_for_input", subtitle: "第二问" } },
      contentState: { phase: "waiting_for_input" },
    });

    // 3. If the user dismissed the card on iPhone (`idle: true`), the same flush immediately falls back
    //    to `/v1/activities/start` so a brand-new urgent request is never stranded!
    s.request
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true, idle: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    s.setSessions([
      { ...codexRunning, updatedAt: 120 },
      { ...agyWaiting, updatedAt: 110, permission: { ...agyWaiting.permission!, requestId: "agy-q-3", title: "第三问" } },
    ]);
    await s.relay.flush();
    expect(s.request).toHaveBeenCalledTimes(5);
    expect(s.request.mock.calls[3]![0]).toBe("https://push.itool.tech/v1/push-to-start/ios-multi-alert/events");
    expect(s.request.mock.calls[4]![0]).toBe("https://push.itool.tech/v1/activities/start");
  });
});

describe("Live Activity text in the phone app's language", () => {
  const waiting: SessionSummary = { ...first, title: "", state: "waiting", pendingPermissions: 1, updatedAt: 5,
    permission: { requestId: "req-1", title: "", options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }, { optionId: "decline", name: "No", kind: "reject_once" }] } };

  it("writes Chinese, as before, for a phone that sent no language", async () => {
    const s = setup();
    s.relay.subscribe(s.subscription); s.setSessions([waiting]); await s.relay.flush();
    expect(s.body().contentState).toMatchObject({ title: "新会话", phase: "waiting_for_approval" });
    expect(s.body().contentState.actions.map((action: { label: string }) => action.label)).toEqual(["拒绝", "允许"]);
    // Exactly the request push services before the language field accept.
    expect(s.body()).not.toHaveProperty("locale");
    s.setSessions([]); await s.relay.flush();
    expect(s.body().contentState).toMatchObject({ title: "任务已结束", subtitle: "打开 App 查看结果" });
  });

  it.each([
    ["en", "Untitled Session", ["Decline", "Allow"], "Tasks ended"],
    ["ja", "新しいセッション", ["拒否", "許可"], "タスクが終了しました"],
  ] as const)("writes %s for a phone that registered in it, and keeps it across a restart", async (locale, title, labels, ended) => {
    const s = setup();
    s.relay.subscribe({ ...s.subscription, locale }); s.setSessions([waiting]); await s.relay.flush();
    expect(s.body().contentState.title).toBe(title);
    expect(s.body().contentState.actions.map((action: { label: string }) => action.label)).toEqual(labels);
    // The push service titles the Lock Screen alert in it.
    expect(s.body().locale).toBe(locale);
    // The transition's notice (the Lock Screen alert's body) is in the same language.
    expect(s.body().notice.task.title).toBe(title);
    s.relay.stop();
    const restarted = s.create(); s.setSessions([]); await restarted.flush();
    expect(s.body().contentState.title).toBe(ended);
  });

  it("gives push-to-start its first words in the registered language, and leaves Chinese to the push service", async () => {
    const register = (s: ReturnType<typeof setup>, locale?: "en" | "ja") => s.relay.registerPushToStart({
      deviceId: "ios-phone-1", pushToStartToken: "fe".repeat(32), platform: "ios", serviceUrl: "https://push.itool.tech",
      grant: "c".repeat(64), expiresAt: Date.now() + 3_600_000, computerKey: "computer-1", ...(locale ? { locale } : {}),
    });
    const chinese = setup(); register(chinese);
    chinese.setSessions([{ ...waiting, state: "running", pendingPermissions: 0, permission: undefined }]); await chinese.relay.flush();
    chinese.setSessions([waiting]); await chinese.relay.flush();
    expect(chinese.request.mock.calls.at(-1)![0]).toBe("https://push.itool.tech/v1/activities/start");
    expect(chinese.body()).not.toHaveProperty("title");
    expect(chinese.body()).not.toHaveProperty("subtitle");

    const english = setup(); register(english, "en");
    english.setSessions([{ ...waiting, state: "running", pendingPermissions: 0, permission: undefined }]); await english.relay.flush();
    english.setSessions([waiting]); await english.relay.flush();
    expect(english.body()).toMatchObject({ phase: "waiting_for_approval", title: "Needs your approval", subtitle: "Open LinkShell to respond" });
  });

  it("keeps silent Live Activity updates while suppressing alert notices and push-to-start when the session is actively focused on desktop", async () => {
    let focusedSession: string | null = first.id;
    const s = setup({ isSessionFocused: (id) => focusedSession === id });
    s.relay.subscribe(s.subscription);
    s.relay.registerPushToStart({
      deviceId: "ios-focused-test",
      pushToStartToken: "cd".repeat(32),
      platform: "ios",
      serviceUrl: "https://push.itool.tech",
      grant: "d".repeat(64),
      expiresAt: Date.now() + 3_600_000,
      computerKey: "computer-1",
    });
    await s.relay.flush();

    // Waiting transition while desktop is actively looking at `task-1`:
    // Live Activity contentState still updates silently (`notice: null`), and push-to-start does NOT fire.
    s.setSessions([{ ...first, state: "waiting", pendingPermissions: 1, updatedAt: 10 }]);
    await s.relay.flush();
    expect(s.request.mock.calls.every((call) => !String(call[0]).includes("/v1/activities/start"))).toBe(true);
    expect(s.body()).toMatchObject({
      notice: null,
      contentState: { phase: "waiting_for_approval", waitingCount: 1 },
    });

    // Once the user switches away (`focusedSession = null`), a new urgent transition fires alerts normally.
    focusedSession = null;
    s.setSessions([{ ...first, state: "running", pendingPermissions: 0, updatedAt: 11 }]);
    await s.relay.flush();
    s.setSessions([{ ...first, state: "error", updatedAt: 12 }]);
    await s.relay.flush();
    expect(s.body().notice?.task).toMatchObject({ id: first.id, phase: "failed" });
  });
});
