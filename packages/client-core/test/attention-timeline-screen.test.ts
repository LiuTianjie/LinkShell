import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentBlock, SessionEvent, SessionSummary, SessionUpdate } from "@linkshell/wire";
import {
  HostLink,
  SCREEN_IDLE_MESSAGE,
  SCREEN_TAKEN_MESSAGE,
  applyEvents,
  attentionEvents,
  attentionPhase,
  attentionPhases,
  createClientStore,
  emptyView,
  evaluateNativeScreenFailure,
  normalizeLegacyScreenError,
  parseNativeScreenFailure,
  permissionOutcomeOf,
  sessionDisplayState,
  sessionHasActiveWork,
} from "../src/index.js";

let seq = 0;
const ev = (update: SessionUpdate): SessionEvent => ({ sessionId: "s", seq: ++seq, ts: 1000 + seq, update });

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "codex:s1",
    nativeId: "s1",
    agent: "codex",
    cwd: "/work",
    state: "running",
    pendingPermissions: 0,
    createdAt: 1,
    updatedAt: 1,
    lastSeq: 0,
    archived: false,
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("timeline permission outcome (U2)", () => {
  it("distinguishes allowed, denied, and closed_unknown approvals and preserves resolutionReason", () => {
    seq = 0;
    const view = applyEvents(emptyView("s"), [
      ev({
        sessionUpdate: "ls_permission",
        requestId: "r-allow",
        title: "Run tests",
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" },
        ],
      }),
      ev({ sessionUpdate: "ls_permission_resolved", requestId: "r-allow", optionId: "yes", reason: "selected" }),
      ev({
        sessionUpdate: "ls_permission",
        requestId: "r-deny",
        title: "Delete folder",
        options: [{ optionId: "no", name: "Deny", kind: "reject_once" }],
      }),
      ev({ sessionUpdate: "ls_permission_resolved", requestId: "r-deny", optionId: "no", reason: "selected" }),
      ev({
        sessionUpdate: "ls_permission",
        requestId: "r-closed",
        title: "Restarted approval",
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      }),
      ev({ sessionUpdate: "ls_permission_resolved", requestId: "r-closed", reason: "host_restarted" }),
    ]);

    const results = view.items.filter((i) => i.kind === "permission-result");
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({ allowed: true, outcome: "allowed", resolutionReason: "selected" });
    expect(results[1]).toMatchObject({ allowed: false, outcome: "denied", resolutionReason: "selected" });
    expect(results[2]).toMatchObject({
      allowed: undefined,
      outcome: "closed_unknown",
      resolutionReason: "host_restarted",
    });

    // Legacy snapshot fallback helper
    expect(permissionOutcomeOf({ allowed: true })).toBe("allowed");
    expect(permissionOutcomeOf({ allowed: false })).toBe("denied");
    expect(permissionOutcomeOf({ allowed: undefined })).toBe("closed_unknown");
  });
});

describe("attention state transitions (U2)", () => {
  it("never collapses offline or unknown into idle or emits finished notifications", () => {
    const running = { s1: makeSession({ id: "s1", state: "running" }) };
    const offline = { s1: makeSession({ id: "s1", state: "offline" }) };
    const unknown = { s1: makeSession({ id: "s1", state: "unknown" }) };
    const idle = { s1: makeSession({ id: "s1", state: "idle" }) };
    const failed = { s1: makeSession({ id: "s1", state: "error" }) };
    const waiting = { s1: makeSession({ id: "s1", state: "idle", pendingPermissions: 1 }) };

    expect(attentionPhase(offline.s1)).toBe("offline");
    expect(attentionPhase(unknown.s1)).toBe("unknown");
    expect(attentionPhase(waiting.s1)).toBe("waiting");

    const pRun = attentionPhases(running);
    expect(attentionEvents(pRun, attentionPhases(offline), offline)).toEqual([]);
    expect(attentionEvents(pRun, attentionPhases(unknown), unknown)).toEqual([]);
    expect(attentionEvents(pRun, attentionPhases(idle), idle)).toEqual([{ sessionId: "s1", kind: "finished" }]);
    expect(attentionEvents(pRun, attentionPhases(failed), failed)).toEqual([{ sessionId: "s1", kind: "failed" }]);
    expect(attentionEvents(pRun, attentionPhases(waiting), waiting)).toEqual([
      { sessionId: "s1", kind: "waiting" },
    ]);
  });

  it("suppresses finished alerts for sub-agents (parentId set) while keeping waiting alerts", () => {
    const subRunning = { sub1: makeSession({ id: "sub1", parentId: "parent", state: "running" }) };
    const subIdle = { sub1: makeSession({ id: "sub1", parentId: "parent", state: "idle" }) };
    const subWaiting = { sub1: makeSession({ id: "sub1", parentId: "parent", state: "waiting" }) };

    const pRun = attentionPhases(subRunning);
    expect(attentionEvents(pRun, attentionPhases(subIdle), subIdle)).toEqual([]);
    expect(attentionEvents(pRun, attentionPhases(subWaiting), subWaiting)).toEqual([
      { sessionId: "sub1", kind: "waiting" },
    ]);
  });

  it("treats idle sessions with running subagents/swarm or background tasks as running across display and attention phases", () => {
    const swarmWorking = makeSession({
      id: "s-swarm",
      state: "idle",
      subagents: { total: 5, running: 3 },
    });
    const taskRunning = makeSession({
      id: "s-task",
      state: "idle",
      tasks: { total: 2, running: 1 },
    });
    const offlineWithSub = makeSession({
      id: "s-off",
      state: "offline",
      subagents: { total: 1, running: 1 },
    });
    const doneAll = makeSession({
      id: "s-swarm",
      state: "idle",
      subagents: { total: 5, running: 0 },
      tasks: { total: 2, running: 0 },
    });

    expect(sessionHasActiveWork(swarmWorking)).toBe(true);
    expect(sessionDisplayState(swarmWorking)).toBe("running");
    expect(attentionPhase(swarmWorking)).toBe("running");

    expect(sessionHasActiveWork(taskRunning)).toBe(true);
    expect(sessionDisplayState(taskRunning)).toBe("running");
    expect(attentionPhase(taskRunning)).toBe("running");

    // Offline sessions must never be promoted to running
    expect(sessionHasActiveWork(offlineWithSub)).toBe(false);
    expect(sessionDisplayState(offlineWithSub)).toBe("offline");
    expect(attentionPhase(offlineWithSub)).toBe("offline");

    // Transitioning from coordinator turn running -> idle while Swarm workers still run must NOT emit finished
    const before = attentionPhases({ "s-swarm": makeSession({ id: "s-swarm", state: "running" }) });
    const mid = attentionPhases({ "s-swarm": swarmWorking });
    expect(attentionEvents(before, mid, { "s-swarm": swarmWorking })).toEqual([]);
    // Only once Swarm workers finish does it emit finished
    const after = attentionPhases({ "s-swarm": doneAll });
    expect(attentionEvents(mid, after, { "s-swarm": doneAll })).toEqual([
      { sessionId: "s-swarm", kind: "finished" },
    ]);
  });
});

describe("native screen failure policy (S2)", () => {
  it("routes rtc_unsupported_fallback and legacy rtc.off string straight to compatible fallback", () => {
    const structured = parseNativeScreenFailure({
      code: "rtc_unsupported_fallback",
      message: "Host prefers byte stream",
    });
    expect(structured).toMatchObject({
      code: "rtc_unsupported_fallback",
      recoverable: true,
      fallbackImmediately: true,
    });
    expect(
      evaluateNativeScreenFailure(structured, { paused: false, retries: 0, canFallBack: true }),
    ).toBe("fallback");

    const legacyRtcOff = normalizeLegacyScreenError("当前电脑暂不支持原生视频直连");
    expect(legacyRtcOff.code).toBe("rtc_unsupported_fallback");
    expect(
      evaluateNativeScreenFailure(legacyRtcOff, { paused: false, retries: 0, canFallBack: true }),
    ).toBe("fallback");
  });

  it("shows terminal failures immediately, retries transient ones, and pauses cleanly", () => {
    const taken = parseNativeScreenFailure({ message: SCREEN_TAKEN_MESSAGE });
    expect(taken).toMatchObject({ code: "taken_over", recoverable: false });
    expect(evaluateNativeScreenFailure(taken, { paused: false, retries: 0, canFallBack: true })).toBe("show");

    const idle = parseNativeScreenFailure({ message: SCREEN_IDLE_MESSAGE });
    expect(idle).toMatchObject({ code: "idle_timeout", recoverable: false });
    expect(evaluateNativeScreenFailure(idle, { paused: false, retries: 0, canFallBack: true })).toBe("show");

    const transient = parseNativeScreenFailure({ code: "transport_timeout", message: "ICE timeout" });
    expect(evaluateNativeScreenFailure(transient, { paused: false, retries: 0, canFallBack: true })).toBe("retry");
    expect(evaluateNativeScreenFailure(transient, { paused: false, retries: 2, canFallBack: true })).toBe("fallback");
    expect(evaluateNativeScreenFailure(transient, { paused: true, retries: 0, canFallBack: true })).toBe("dormant");
  });
});

describe("store takeQueued with protocol v5 server content", () => {
  it("prefers full server-returned content blocks from sessions.unqueue over local text summary", async () => {
    const link = new HostLink({ url: "ws://host-unqueue" });
    const fullBlocks: ContentBlock[] = [
      { type: "text", text: "Check PDF" },
      { type: "resource_link", uri: "/work/uploads/spec.pdf", name: "spec.pdf", mimeType: "application/pdf" },
    ];
    vi.spyOn(link, "call").mockResolvedValue({ removed: true, content: fullBlocks });

    const store = createClientStore(link);
    store.setState({
      sessions: {
        "codex:s1": makeSession({
          queue: [{ clientMessageId: "q-1", text: "Check PDF", images: 0, attachments: 1 }],
        }),
      },
    });

    const taken = await store.getState().takeQueued("codex:s1", "q-1");
    expect(taken).toEqual(fullBlocks);
  });
});
