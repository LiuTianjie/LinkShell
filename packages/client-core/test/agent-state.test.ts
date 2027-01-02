import { describe, expect, it } from "vitest";
import type { SessionEvent, SessionSummary, SessionUpdate } from "@linkshell/wire";
import { liveActivity } from "../src/activity.js";
import { buildSlashCommands } from "../src/slash-commands.js";
import { liveTurnMode, modeFromPrompt, turnModeLabel, turnModeOf } from "../src/modes.js";
import { describeFailures, describeSteps, describeTurnWork, foldTurnTimeline, isStep, tallySteps, type Step } from "../src/steps.js";
import { sessionDisplayState, sessionStateLabel, sessionStateMarked, sessionStateTone } from "../src/attention.js";
import { subagentCounts, subagentDisplay, subagentRecordLive, subagentRoleLabel, subagentStatus, timelineSubagents } from "../src/subagents.js";
import { applyEvents, emptyView, findTool, prependEvents, type SessionView, type TimelineItem } from "../src/timeline.js";

// Fixtures cut from real host logs (ids and wording kept, long text shortened).

let seq = 0;
const ev = (update: SessionUpdate, ts = 1_000 + seq * 10): SessionEvent => ({ sessionId: "s", seq: ++seq, ts, update });
const text = (value: string) => ({ type: "text" as const, text: value });
type Tool = Extract<TimelineItem, { kind: "tool" }>;

function allTools(view: SessionView): Tool[] {
  return view.items.flatMap((item) => (item.kind === "tool" ? [item, ...(item.sub ? allTools(item.sub) : [])] : []));
}
const running = (view: SessionView) => allTools(view).filter((tool) => tool.status === "in_progress" || tool.status === "pending");

describe("a turn that ended shows nothing running", () => {
  it("settles a call whose end was never reported (Antigravity run_command)", () => {
    seq = 0;
    const view = applyEvents(emptyView("antigravity:edb562c9"), [
      ev({ sessionUpdate: "user_message_chunk", messageId: "agy:user:9", content: text("verify") }),
      ev({ sessionUpdate: "ls_status", state: "running", turnActive: true }),
      ev({ sessionUpdate: "tool_call", toolCallId: "agy:tc:2584:0", title: "edit_file", name: "edit_file", kind: "edit", status: "completed", rawInput: { file_path: "/x/live-gemini-adapter.test.ts" } }),
      ev({ sessionUpdate: "tool_call", toolCallId: "agy:tc:2584:1", title: "Verify 127 tests pass and restart Dev Host cleanly", name: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "(cd packages/host && npx vitest run test/live*.test.ts)" } }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "agy:msg:2587", content: text("All 127 host tests passed; finishing the isolated Dev Host restart now.") }),
      ev({ sessionUpdate: "ls_message_done", messageId: "agy:msg:2587", role: "agent" }),
      ev({ sessionUpdate: "ls_status", state: "idle", turnActive: false }),
    ]);
    expect(running(view)).toHaveLength(0);
    const call = findTool(view, "agy:tc:2584:1")!;
    expect(call).toMatchObject({ status: "completed", endUnreported: true });
    expect(isStep(call)).toBe(true);
    // The finished turn's work folds: no row of its own with a spinner.
    const rows = foldTurnTimeline(view.items, new Set(), { agent: "antigravity", turnBreaks: view.turnBreaks, turnActive: view.turnActive });
    expect(rows.some((row) => row.type === "item" && row.item.id === "agy:tc:2584:1")).toBe(false);
  });

  it("keeps the live turn's running call running, and its real end replaces the assumed one", () => {
    seq = 0;
    const start = [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "c", title: "npm test", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } }),
    ];
    const live = applyEvents(emptyView("s"), start);
    expect(findTool(live, "c")!.status).toBe("in_progress");
    expect(liveActivity(live).echo).toBe("tool");
    const ended = applyEvents(live, [ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }, 2_000)]);
    expect(findTool(ended, "c")).toMatchObject({ status: "completed", endUnreported: true, endedTs: 2_000 });
    const reported = applyEvents(ended, [ev({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "failed" }, 3_000)]);
    expect(findTool(reported, "c")).toMatchObject({ status: "failed", endedTs: 3_000 });
    expect(findTool(reported, "c")!.endUnreported).toBeUndefined();
  });

  it("runs a settled call again when it is reported running in a new turn, not after its turn", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "c", title: "Build", kind: "execute", status: "in_progress" }),
      ev({ sessionUpdate: "ls_status", state: "idle", turnActive: false }),
      ev({ sessionUpdate: "tool_call", toolCallId: "c", title: "Build", kind: "execute", status: "in_progress" }),
    ]);
    expect(findTool(view, "c")!.status).toBe("completed");
    view = applyEvents(view, [
      ev({ sessionUpdate: "ls_status", state: "running", turnActive: true }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "in_progress" }),
    ]);
    expect(findTool(view, "c")!.status).toBe("in_progress");
  });

  it("does not reopen a finished call announced again from a transcript (Claude replay)", () => {
    seq = 0;
    const view = applyEvents(emptyView("claude:5b22776b"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "toolu_bdrk_015K", title: "Agent: Review inspector files", name: "Agent", kind: "other", detail: { type: "subagent", action: "spawn", task: "Review inspector files", agentType: "fork" }, status: "in_progress" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "toolu_bdrk_015K", status: "completed", content: [{ type: "content", content: text("[Subagent hand-back] report") }] }, 5_000),
      // seq 9310: the same call, its original timestamp, announced as running again.
      ev({ sessionUpdate: "tool_call", toolCallId: "toolu_bdrk_015K", title: "Agent: Review inspector files", name: "Agent", kind: "other", detail: { type: "subagent", action: "spawn", task: "Review inspector files", agentType: "fork" }, status: "in_progress" }, 900),
    ]);
    expect(findTool(view, "toolu_bdrk_015K")).toMatchObject({ status: "completed", endedTs: 5_000 });
    expect(subagentStatus(findTool(view, "toolu_bdrk_015K")!).phase).toBe("completed");
  });
});

describe("sub-agents keep their own clock", () => {
  it("leaves a background agent that outlives its turn running until its own end", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "bg", title: "Agent: research", kind: "other", status: "completed", detail: { type: "subagent", action: "spawn", task: "research", state: "running" } }),
      ev({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: "bg" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "bg-read", title: "Read a.ts", kind: "read", status: "in_progress", parentToolCallId: "bg" }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
    ]);
    // The parent's turn ended; the worker's call is the worker's.
    expect(findTool(view, "bg-read")!.status).toBe("in_progress");
    expect(subagentStatus(findTool(view, "bg")!).live).toBe(true);
    expect(subagentCounts(view)).toEqual({ total: 1, running: 1 });
    view = applyEvents(view, [ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn", parentToolCallId: "bg" })]);
    expect(findTool(view, "bg-read")).toMatchObject({ status: "completed", endUnreported: true });
  });

  it("settles a sub-agent call left running without any state once its timeline is idle (Claude, 11 stale spawns)", () => {
    seq = 0;
    const view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "a", title: "Agent: i18n G1", kind: "other", status: "in_progress", detail: { type: "subagent", action: "spawn", task: "i18n G1" } }),
      ev({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: "a" }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn", parentToolCallId: "a" }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
    ]);
    expect(subagentStatus(findTool(view, "a")!).live).toBe(false);
    expect(subagentCounts(view)).toEqual({ total: 1, running: 0 });
  });

  it("moves a fork's events under the call that started it, once, and ignores the fork's echo of that call", () => {
    seq = 0;
    const spawn = (id: string, task: string, parent?: string): SessionUpdate => ({
      sessionUpdate: "tool_call", toolCallId: id, title: `Agent: ${task}`, name: "Agent", kind: "other", status: "in_progress",
      detail: { type: "subagent", action: "spawn", task, agentType: "fork" }, ...(parent ? { parentToolCallId: parent } : {}),
    });
    const view = applyEvents(emptyView("claude:5b22776b"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev(spawn("toolu_01LK", "Review desktop rendering")),
      ev({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: "toolu_01LK" }),
      // seq 607–614: the inner fork's own events arrive before the call that started it.
      ev({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: "toolu_015K" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "toolu_014v", title: "Read AGENTS.md", name: "Bash", kind: "execute", status: "in_progress", parentToolCallId: "toolu_015K" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "toolu_014v", status: "completed", parentToolCallId: "toolu_015K" }),
      // seq 640–641: the fork's transcript repeats its own start ("that fork is you").
      ev({ ...spawn("toolu_015K", "Review inspector files", "toolu_015K") }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "toolu_015K", status: "completed", content: [{ type: "content", content: text("Fork started — that fork is you.") }], parentToolCallId: "toolu_015K" }),
      // seq 702: announced under its real parent.
      ev(spawn("toolu_015K", "Review inspector files", "toolu_01LK")),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn", parentToolCallId: "toolu_015K" }),
      // seq 1362: its hand-back.
      ev({ sessionUpdate: "tool_call_update", toolCallId: "toolu_015K", status: "completed", content: [{ type: "content", content: text("[Subagent hand-back] report") }], parentToolCallId: "toolu_01LK" }),
    ]);
    expect(view.items.filter((item) => item.kind === "tool").map((item) => item.id)).toEqual(["toolu_01LK"]);
    const outer = findTool(view, "toolu_01LK")!;
    const inner = outer.sub!.items.find((item): item is Tool => item.kind === "tool" && item.id === "toolu_015K")!;
    expect(inner).toMatchObject({ title: "Agent: Review inspector files", status: "completed" });
    expect(inner.placeholder).toBeUndefined();
    expect(inner.sub!.items.map((item) => item.id)).toEqual(["toolu_014v"]);
    expect(timelineSubagents(view).map((item) => item.id)).toEqual(["toolu_01LK", "toolu_015K"]);
    expect(subagentCounts(view)).toEqual({ total: 2, running: 1 });
  });

  it("keeps a placeholder running only while its agent is in a turn", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: "orphan" }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m", content: text("working"), parentToolCallId: "orphan" }),
    ]);
    expect(findTool(view, "orphan")).toMatchObject({ placeholder: true, status: "in_progress" });
    view = applyEvents(view, [ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn", parentToolCallId: "orphan" })]);
    expect(findTool(view, "orphan")).toMatchObject({ status: "completed", endUnreported: true });
    view = applyEvents(view, [ev({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: "orphan" })]);
    expect(findTool(view, "orphan")!.status).toBe("in_progress");
  });

  it("folds a spawn whose launch failed (Antigravity swarm, 7 failed) and counts it as a failed agent", () => {
    seq = 0;
    const view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "user_message_chunk", messageId: "u", content: text("/swarm") }),
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "agy:tc:98:1", title: "swarm", name: "swarm", kind: "other", status: "failed", detail: { type: "subagent", action: "spawn", agentType: "swarm" } }),
      ev({ sessionUpdate: "tool_call", toolCallId: "agy:tc:98:2", title: "read_board", name: "read_board", kind: "other", status: "completed", detail: { type: "subagent", action: "list", name: "Swarm Board" } }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "done", content: text("Done.") }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
    ]);
    expect(isStep(findTool(view, "agy:tc:98:1")!)).toBe(true);
    expect(subagentStatus(findTool(view, "agy:tc:98:1")!).phase).toBe("failed");
  });
});

describe("who says how a sub-agent is doing", () => {
  const call = (patch: Partial<Tool>): Tool => ({ kind: "tool", id: "x", title: "swarm", toolKind: "other", status: "completed", content: [], output: "", ts: 1, detail: { type: "subagent", action: "spawn" }, ...patch });
  const record = { toolCallId: "x", task: "t", running: true, startedAt: 1 };

  it("prefers the agent's own report, then the computer's record, then the call", () => {
    expect(subagentStatus(call({}), record).phase).toBe("running");
    expect(subagentStatus(call({ detail: { type: "subagent", action: "spawn", state: "stopped" } }), record).phase).toBe("stopped");
    expect(subagentStatus(call({ status: "in_progress" }), { ...record, running: false }).phase).toBe("completed");
    expect(subagentStatus(call({ status: "in_progress" })).phase).toBe("running");
    expect(subagentStatus(call({}), undefined, "paused")).toEqual({ phase: "paused", live: true });
  });

  it("counts the list it shows (records joined with the timeline), else the host's live numbers", () => {
    const view = { items: [call({})] };
    // A count the list doesn't back is what showed "2 running" over an empty sheet.
    expect(subagentCounts(view, [record], { total: 4, running: 2 })).toEqual({ total: 1, running: 1 });
    expect(subagentCounts(view, undefined, { total: 4, running: 2 })).toEqual({ total: 4, running: 2 });
    expect(subagentCounts(view, [record, { ...record, toolCallId: "y", running: false }])).toEqual({ total: 2, running: 1 });
    expect(subagentCounts(view)).toEqual({ total: 1, running: 0 });
  });
});

describe("the pill's count from the timeline alone (no live numbers from the host)", () => {
  it("counts a spawn its end reported by state as not running, whatever its call still says", () => {
    seq = 0;
    const spawn = (id: string, state?: "completed" | "failed" | "stopped" | "unknown" | "running"): SessionUpdate => ({
      sessionUpdate: "tool_call", toolCallId: id, title: `Agent: ${id}`, name: "Agent", kind: "other", status: "in_progress",
      detail: { type: "subagent", action: "spawn", task: id, ...(state ? { state } : {}) },
    });
    let view = applyEvents(emptyView("claude:s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev(spawn("done")), ev(spawn("broke")), ev(spawn("halted")), ev(spawn("lost")), ev(spawn("busy")),
    ]);
    expect(subagentCounts(view)).toEqual({ total: 5, running: 5 });
    // The host ends every Claude sub-agent with `detail.state`, the call's own status left as it was.
    view = applyEvents(view, [
      ev({ sessionUpdate: "tool_call_update", toolCallId: "done", detail: { type: "subagent", action: "spawn", task: "done", state: "completed" } }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "broke", detail: { type: "subagent", action: "spawn", task: "broke", state: "failed" } }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "halted", detail: { type: "subagent", action: "spawn", task: "halted", state: "stopped" } }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "lost", detail: { type: "subagent", action: "spawn", task: "lost", state: "unknown" } }),
    ]);
    expect(["done", "broke", "halted", "lost", "busy"].map((id) => subagentStatus(findTool(view, id)!).phase)).toEqual(["completed", "failed", "stopped", "unknown", "running"]);
    expect(subagentCounts(view)).toEqual({ total: 5, running: 1 });
  });

  it("lets a record's reported state win over its running flag", () => {
    const record = { toolCallId: "r", task: "t", running: true, startedAt: 1 };
    expect(subagentRecordLive(record)).toBe(true);
    expect(subagentRecordLive({ ...record, state: "completed" })).toBe(false);
    expect(subagentRecordLive({ ...record, running: false, state: "paused" })).toBe(true);
  });
});

describe("what a sub-agent is called", () => {
  it("translates names the host made up, and keeps Swarm as the product word", () => {
    expect(subagentDisplay({ name: "Swarm Worker 3" }, "zh").title).toBe("Swarm 成员 3");
    expect(subagentDisplay({ name: "Swarm Worker 3" }, "ja").title).toBe("Swarm ワーカー 3");
    expect(subagentDisplay({ name: "Swarm Board" }, "zh").title).toBe("Swarm 讨论板");
    expect(subagentDisplay({ name: "Workflow Agent" }, "en").title).toBe("Workflow agent");
    expect(subagentDisplay({ agentType: "工作流" }, "en").title).toBe("Workflow");
    expect(subagentDisplay({ title: "Sub-agent" }, "en").title).toBe("Subagent");
    expect(subagentDisplay({ title: "Sub-agent: fix the login" }, "zh").title).toBe("fix the login");
    expect(subagentDisplay(undefined, "ja").title).toBe("サブエージェント");
    expect(subagentDisplay({}, "zh", "parent").title).toBe("上级智能体");
  });

  it("names known types as short roles and leaves the ones users and agents define as written", () => {
    expect(["general-purpose", "Explore", "fork", "research", "teamwork_worker", "DeepInvestigator", "swarm"].map((type) => subagentRoleLabel(type, "zh"))).toEqual(["通用", "探索", "分身", "调研", "团队成员", "深度调查", "Swarm 成员"]);
    expect(subagentRoleLabel("code-reviewer", "zh")).toBe("code-reviewer");
    expect(subagentRoleLabel("DeepCoder", "en")).toBe("Coder");
    expect(subagentRoleLabel(undefined)).toBeUndefined();
  });

  it("never translates a name the user or the agent chose, and adds the role only when it says more", () => {
    expect(subagentDisplay({ name: "Researcher", agentType: "research" }, "zh")).toEqual({ title: "Researcher", role: "调研" });
    expect(subagentDisplay({ name: "auditor-2", agentType: "swarm" }, "en")).toEqual({ title: "auditor-2", role: "Swarm worker" });
    expect(subagentDisplay({ name: "Swarm Worker 2", agentType: "swarm" }, "zh")).toEqual({ title: "Swarm 成员 2" });
    expect(subagentDisplay({ agentType: "Explore", task: "Find the bug" }, "en")).toEqual({ title: "Explore" });
    expect(subagentDisplay({ task: "Find the bug\nand fix it" }, "en")).toEqual({ title: "Find the bug" });
    expect(subagentDisplay({ workflowName: "research", agentType: "workflow" }, "zh")).toEqual({ title: "research", role: "工作流" });
  });
});

describe("a session's state, one rule for every client", () => {
  const base: SessionSummary = { id: "s", nativeId: "s", agent: "claude", cwd: "/w", state: "idle", pendingPermissions: 0, createdAt: 1, updatedAt: 1, lastSeq: 0, archived: false };
  it("waits on the person first, then says running, failed, offline or idle", () => {
    expect(sessionDisplayState({ ...base, state: "running", asyncQuestions: [{ id: "q", title: "Which?", options: [] }] } as SessionSummary)).toBe("waiting-answer");
    expect(sessionDisplayState({ ...base, state: "running", pendingPermissions: 1 })).toBe("waiting-approval");
    expect(sessionDisplayState({ ...base, state: "waiting" })).toBe("needs-you");
    expect(sessionDisplayState({ ...base, state: "running" })).toBe("running");
    expect(sessionDisplayState({ ...base, state: "error" })).toBe("failed");
    expect(sessionDisplayState({ ...base, state: "offline" })).toBe("offline");
    expect(sessionDisplayState({ ...base, state: "unknown" })).toBe("offline");
    expect(sessionDisplayState(base)).toBe("idle");
    // A computer that can't be reached says nothing current about its sessions.
    expect(sessionDisplayState({ ...base, state: "running" }, { reachable: false })).toBe("offline");
  });

  it("colours only running, waiting and failed; offline is a grey mark, idle has none", () => {
    expect(sessionStateTone("offline")).toBe("neutral");
    expect(sessionStateMarked("offline")).toBe(true);
    expect(sessionStateMarked("idle")).toBe(false);
    expect(sessionStateTone("needs-you")).toBe("waiting");
    expect([sessionStateLabel("offline", "zh"), sessionStateLabel("waiting-answer", "en"), sessionStateLabel("failed", "ja")]).toEqual(["离线", "Awaiting answer", "エラー"]);
  });
});

describe("history pages", () => {
  it("a page boundary inside a turn does not settle the calls still running at it", () => {
    seq = 0;
    const events = [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "c", title: "Build", kind: "execute", status: "in_progress" }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m", content: text("still building") }),
    ];
    const later = applyEvents({ ...emptyView("s"), startSeq: 2 }, events.slice(2));
    const joined = prependEvents(later, events.slice(0, 2), 0);
    expect(findTool(joined, "c")!.status).toBe("in_progress");
  });
});

describe("turn modes", () => {
  it("carries the reported mode onto the turn and the live session, and clears it at the end", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "user_message_chunk", messageId: "agy:user:2478", content: text("把 Dive 的问题彻查一遍") }),
      ev({ sessionUpdate: "ls_turn", state: "started", mode: "boost" } as SessionUpdate),
      ev({ sessionUpdate: "user_message_chunk", messageId: "agy:user:2479", content: text("顺便看看日志") }),
    ]);
    expect(liveTurnMode(view)).toBe("boost");
    expect(turnModeOf(view, view.items[0]!)).toBe("boost");
    expect(turnModeOf(view, view.items[1]!)).toBeUndefined();
    view = applyEvents(view, [ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" })]);
    expect(liveTurnMode(view)).toBeUndefined();
    expect(turnModeOf(view, view.items[0]!)).toBe("boost");
  });

  it("reads the mode from the command in logs written before hosts reported it (edb562c9 seq 12332)", () => {
    seq = 0;
    const view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "user_message_chunk", messageId: "agy:user:2478", content: text("/boost 我觉得现在让你修问题") }),
      ev({ sessionUpdate: "ls_status", state: "running", turnActive: true }),
    ]);
    expect(liveTurnMode(view)).toBe("boost");
    expect(modeFromPrompt("/teamwork-preview 重构")).toBe("teamwork");
    expect(modeFromPrompt("/swarm")).toBe("swarm");
    expect(modeFromPrompt("/boosted")).toBeUndefined();
    expect(modeFromPrompt("看看 /boost")).toBeUndefined();
  });

  it("shows a mode this app doesn't know as nothing, and names known ones in three languages", () => {
    seq = 0;
    const view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "user_message_chunk", messageId: "u", content: text("go") }),
      ev({ sessionUpdate: "ls_turn", state: "started", mode: "hyperdrive" } as SessionUpdate),
    ]);
    expect(liveTurnMode(view)).toBeUndefined();
    expect([turnModeLabel("swarm", "zh"), turnModeLabel("swarm", "en"), turnModeLabel("teamwork", "ja")]).toEqual(["Swarm 编队", "Swarm", "Teamwork"]);
  });

  it("keeps a turn's mode when its page is joined to later history", () => {
    seq = 0;
    const events = [
      ev({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("deep dive") }),
      ev({ sessionUpdate: "ls_turn", state: "started", mode: "teamwork" } as SessionUpdate),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
      ev({ sessionUpdate: "user_message_chunk", messageId: "u2", content: text("next") }),
    ];
    const later = applyEvents({ ...emptyView("s"), startSeq: 3 }, events.slice(3));
    const joined = prependEvents(later, events.slice(0, 3), 0);
    expect(turnModeOf(joined, joined.items[0]!)).toBe("teamwork");
  });
});

describe("folded work, in the reader's language", () => {
  const board = (id: string, action: "list" | "wait" | "message"): Step => ({ kind: "tool", id, title: "read_board", toolKind: "other", status: "completed", content: [], output: "", ts: 1, endedTs: 2, detail: { type: "subagent", action, name: "Swarm Board" } });
  const command = (id: string, status: "completed" | "failed" = "completed"): Step => ({ kind: "tool", id, title: "npm test", toolKind: "execute", status, content: [], output: "", ts: 1, endedTs: 2, rawInput: { command: "npm test" } });

  it("sums a Swarm Board's reads, waits and posts as one part instead of a thousand tools", () => {
    const steps = [board("b1", "list"), board("b2", "wait"), board("b3", "message"), command("c1")];
    expect(describeSteps(tallySteps(steps))).toBe("已协调智能体 3 次，已运行 1 个命令");
    expect(describeSteps(tallySteps(steps), "en")).toBe("Coordinated agents 3 times, ran 1 command");
    expect(describeSteps(tallySteps(steps), "ja")).toBe("エージェントと 3 回やり取り、1 個のコマンドを実行");
  });

  it("says the duration and failures in en and ja", () => {
    expect(describeTurnWork([command("c1")], 125_000, "en").label).toBe("Took 2m 5s");
    expect(describeTurnWork([command("c1")], 125_000, "ja").label).toBe("所要 2分5秒");
    expect(describeTurnWork([command("c1")], 125_000).label).toBe("用时 2 分 5 秒");
    expect(describeFailures(tallySteps([command("c1", "failed")]), "en")).toBe(" (1 tool call didn't succeed)");
  });
});

describe("Antigravity's own commands in the picker", () => {
  // As the host advertises them (session edb562c9, seq 4).
  const advertised = [
    { name: "boost", description: "深度思考、多视角分析与严格验证模式", hint: "<复杂问题或任务>" },
    { name: "teamwork", description: "启动多 Agent 协作团队共同完成大型项目", hint: "<项目任务>" },
    { name: "my-skill", description: "用户自己写的技能" },
  ];
  it("offers /boost and /teamwork in the reader's language, and leaves user skills as written", () => {
    const en = buildSlashCommands({ agent: "antigravity", advertised, locale: "en" });
    expect(en.find((c) => c.name === "boost")).toMatchObject({ description: "Boost: deep thinking, analysis from several angles and strict verification", hint: "<hard problem or task>" });
    expect(en.find((c) => c.name === "teamwork")?.hint).toBe("<project>");
    expect(en.find((c) => c.name === "my-skill")?.description).toBe("用户自己写的技能");
    const zh = buildSlashCommands({ agent: "antigravity", advertised, locale: "zh" });
    expect(zh.find((c) => c.name === "boost")?.description).toBe("深度思考、多视角分析与严格验证模式");
  });
});
