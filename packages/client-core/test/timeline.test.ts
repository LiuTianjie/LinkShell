import { describe, expect, it } from "vitest";
import type { SessionEvent, SessionUpdate } from "@linkshell/wire";
import {
  addOptimisticMessage,
  answeredQuestions,
  applyEvent,
  asyncQuestionReply,
  applyEvents,
  emptyView,
  findTool,
  markMessageFailed,
  prependEvents,
  startWindow,
  type TimelineItem,
} from "../src/timeline.js";

let seq = 0;
const ev = (update: SessionUpdate, ts = 1000 + seq): SessionEvent => ({ sessionId: "s", seq: ++seq, ts, update });
const text = (t: string) => ({ type: "text" as const, text: t });
const kinds = (items: TimelineItem[]) => items.map((i) => i.kind);

describe("timeline reducer", () => {
  it("upserts ACP messages, clears tool snapshots, and preserves a child's pending action after its parent finishes", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "ls_message", role: "agent", messageId: "m", content: [text("original")] }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m", content: text(" chunk") }),
      ev({ sessionUpdate: "ls_message", role: "agent", messageId: "m", content: [text("replacement")] }),
      ev({ sessionUpdate: "tool_call", toolCallId: "t", title: "Edit", kind: "edit", status: "completed", rawInput: { secret: "old" }, content: [{ type: "diff", path: "/file", oldText: "a", newText: "b" }] }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "t", name: "", rawInput: null, content: [], replaceContent: true, replaceOutput: "fresh", status: "in_progress" }),
      ev({ sessionUpdate: "ls_permission", requestId: "p", childSessionId: "child", title: "Child approval", options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
    ]);
    expect(view.items.filter((item) => item.kind === "agent")).toMatchObject([{ id: "m", text: "replacement", streaming: false }]);
    // Reported running again, then its turn ended without its end: it no longer shows as running.
    expect(findTool(view, "t")).toMatchObject({ rawInput: null, content: [], output: "fresh", status: "completed", endUnreported: true });
    expect(view).toMatchObject({ state: "waiting", turnActive: false }); expect(view.permissions).toHaveLength(1);
    view = applyEvent(view, ev({ sessionUpdate: "ls_permission_resolved", requestId: "p", optionId: "yes" }));
    expect(view.permissions).toHaveLength(0); expect(view.state).toBe("idle");
    view = applyEvent(view, ev({ sessionUpdate: "ls_message", role: "agent", messageId: "m", content: [] }));
    expect(view.items.find((item) => item.id === "m")).toMatchObject({ text: "", attachments: [] });
  });
  it("keeps goals across turn ends and does not restore an old goal when paging history", () => {
    seq = 0;
    const old = ev({ sessionUpdate: "ls_goal", goal: { objective: "Old", status: "active" } });
    let view = applyEvents(emptyView("s"), [old, ev({ sessionUpdate: "ls_goal", goal: { objective: "Current", status: "paused", tokenBudget: 3000, tokensUsed: 100 } }), ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" })]);
    expect(view.goal).toMatchObject({ objective: "Current", status: "paused", tokensUsed: 100 });
    view = applyEvent(view, ev({ sessionUpdate: "ls_goal", goal: null }));
    expect(prependEvents(view, [old], 0).goal).toBeNull();
  });
  it("streams an agent message into one item and closes it", () => {
    seq = 0;
    let v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("fix it") }),
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("Found ") }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("it") }),
    ]);
    expect(kinds(v.items)).toEqual(["user", "agent"]);
    expect(v.items[1]).toMatchObject({ text: "Found it", streaming: true });
    expect(v).toMatchObject({ state: "running", turnActive: true });
    v = applyEvent(v, ev({ sessionUpdate: "ls_message_done", messageId: "m1", role: "agent" }));
    v = applyEvent(v, ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }));
    expect(v.items[1]).toMatchObject({ streaming: false });
    expect(v).toMatchObject({ state: "idle", turnActive: false, lastSeq: 6 });
  });

  it("only re-creates the item a chunk touched", () => {
    seq = 0;
    const v1 = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("hi") }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("a") }),
    ]);
    const v2 = applyEvent(v1, ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("b") }));
    expect(v2.items[0]).toBe(v1.items[0]);
    expect(v2.items[1]).not.toBe(v1.items[1]);
  });

  it("ignores events it has already applied (replay after reconnect)", () => {
    seq = 0;
    const events = [
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("one") }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text(" two") }),
    ];
    const once = applyEvents(emptyView("s"), events);
    const twice = applyEvents(once, events);
    expect(twice).toBe(once);
    expect((twice.items[0] as { text: string }).text).toBe("one two");
  });

  it("keeps thoughts separate from the answer with the same message id", () => {
    seq = 0;
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "agent_thought_chunk", messageId: "m1", content: text("thinking") }, 1000),
      ev({ sessionUpdate: "ls_message_done", messageId: "m1", role: "thought" }, 4000),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("answer") }),
    ]);
    expect(kinds(v.items)).toEqual(["thought", "agent"]);
    expect(v.items[0]).toMatchObject({ text: "thinking", streaming: false, ts: 1000, endedTs: 4000 });
  });

  it("merges tool call updates, appends streamed output and records duration", () => {
    seq = 0;
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "tool_call", toolCallId: "t1", title: "npm test", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } }, 1000),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "t1", appendOutput: "PASS a\n" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "t1", appendOutput: "PASS b\n" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { exitCode: 0 } }, 3500),
    ]);
    expect(v.items).toHaveLength(1);
    expect(v.items[0]).toMatchObject({
      kind: "tool",
      title: "npm test",
      status: "completed",
      output: "PASS a\nPASS b\n",
      rawOutput: { exitCode: 0 },
      ts: 1000,
      endedTs: 3500,
    });
  });

  it("keeps an edit's diff when the result is only a status line", () => {
    seq = 0;
    const diff = { type: "diff" as const, path: "/p/a.css", oldText: "a {}", newText: "a { color: red }" };
    const note = { type: "content" as const, content: text("The file has been updated.") };
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit a.css", kind: "edit", status: "in_progress", content: [diff] }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed", content: [note] }),
    ]);
    expect(v.items[0]).toMatchObject({ content: [diff, note] });
    // A result that brings its own diff replaces the old one.
    const newer = { ...diff, newText: "a { color: blue }" };
    const w = applyEvents(v, [ev({ sessionUpdate: "tool_call_update", toolCallId: "e1", content: [newer] })]);
    expect(w.items[0]).toMatchObject({ content: [newer] });
  });

  it("stops streaming text when a tool starts", () => {
    seq = 0;
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("Let me check") }),
      ev({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read a.ts", kind: "read", status: "in_progress" }),
    ]);
    expect(v.items[0]).toMatchObject({ streaming: false });
  });

  it("keeps one plan card per turn and updates it in place", () => {
    seq = 0;
    const plan = (done: number) =>
      ev({
        sessionUpdate: "plan",
        entries: ["a", "b", "c"].map((content, i) => ({ content, priority: "medium" as const, status: i < done ? ("completed" as const) : ("pending" as const) })),
      });
    let v = applyEvents(emptyView("s"), [ev({ sessionUpdate: "ls_turn", state: "started" }), plan(1), ev({ sessionUpdate: "agent_message_chunk", messageId: "m", content: text("x") }), plan(2)]);
    expect(kinds(v.items)).toEqual(["plan", "agent"]);
    expect((v.items[0] as { entries: { status: string }[] }).entries.map((e) => e.status)).toEqual(["completed", "completed", "pending"]);
    v = applyEvents(v, [ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }), ev({ sessionUpdate: "ls_turn", state: "started" }), plan(0)]);
    expect(kinds(v.items)).toEqual(["plan", "agent", "plan"]);
  });

  it("starts a fresh clock and plan when running status arrives before the next native turn", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "first" }, 1000),
      ev({ sessionUpdate: "plan", entries: [{ content: "First turn", priority: "medium", status: "completed" }] }),
      ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "first", stopReason: "end_turn" }, 2000),
      ev({ sessionUpdate: "ls_status", state: "running" }, 10_000),
    ]);
    // Codex announces its thread status before turn/started. This gap is not the previous turn.
    expect(view.turnActive).toBe(true);
    expect(view.turnStartedAt).toBeUndefined();
    expect(view.planId).toBeUndefined();
    view = applyEvents(view, [
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "second" }, 10_020),
      ev({ sessionUpdate: "plan", entries: [{ content: "Second turn", priority: "medium", status: "pending" }] }),
    ]);
    expect(view.turnStartedAt).toBe(10_020);
    expect(view.items.filter((item) => item.kind === "plan")).toMatchObject([
      { entries: [{ content: "First turn" }] },
      { entries: [{ content: "Second turn" }] },
    ]);
  });

  it("preserves a running turn's clock and plan on duplicate native or anonymous starts", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_status", state: "running" }, 900),
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "same" }, 1000),
      ev({ sessionUpdate: "plan", entries: [{ content: "Current plan", priority: "medium", status: "pending" }] }),
    ]);
    const planId = view.planId;
    view = applyEvents(view, [
      ev({ sessionUpdate: "ls_status", state: "waiting" }, 2000),
      ev({ sessionUpdate: "ls_status", state: "running" }, 2100),
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "same" }, 2200),
      ev({ sessionUpdate: "ls_turn", state: "started" }, 2300),
    ]);
    expect(view.turnStartedAt).toBe(1000);
    expect(view.planId).toBe(planId);
  });

  it("resets the clock and plan when a different native turn starts without an intervening end", () => {
    seq = 0;
    let view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "first" }, 1000),
      ev({ sessionUpdate: "plan", entries: [{ content: "Previous plan", priority: "medium", status: "pending" }] }),
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "second" }, 4000),
    ]);
    expect(view.turnStartedAt).toBe(4000);
    expect(view.planId).toBeUndefined();
    view = applyEvent(view, ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "first", stopReason: "end_turn" }, 4100));
    expect(view.turnActive).toBe(true);
  });

  it("does not restore an older turn's clock when paging during the next turn's status-only start", () => {
    seq = 0;
    const earlier = [ev({ sessionUpdate: "ls_turn", state: "started", turnId: "first" }, 1000)];
    const view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "first", stopReason: "end_turn" }, 2000),
      ev({ sessionUpdate: "ls_status", state: "running" }, 4000),
    ]);
    const joined = prependEvents(view, earlier, 0);
    expect(joined.turnActive).toBe(true);
    expect(joined.turnStartedAt).toBeUndefined();
    expect(applyEvent(joined, ev({ sessionUpdate: "ls_turn", state: "started", turnId: "second" }, 4020)).turnStartedAt).toBe(4020);
  });

  it("tracks permission requests and leaves a record when one is answered", () => {
    seq = 0;
    const options = [
      { optionId: "accept", name: "Allow", kind: "allow_once" as const },
      { optionId: "decline", name: "Decline", kind: "reject_once" as const },
    ];
    let v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "ls_permission", requestId: "r1", title: "Run command", detail: "rm -rf build", options }),
    ]);
    expect(v.state).toBe("waiting");
    expect(v.permissions).toHaveLength(1);
    v = applyEvent(v, ev({ sessionUpdate: "ls_permission_resolved", requestId: "r1", optionId: "decline" }));
    expect(v.permissions).toHaveLength(0);
    expect(v.state).toBe("running");
    expect(v.items.at(-1)).toMatchObject({ kind: "permission-result", title: "Run command", optionName: "Decline", allowed: false });
    // A duplicate resolution changes nothing.
    const again = applyEvent(v, ev({ sessionUpdate: "ls_permission_resolved", requestId: "r1" }));
    expect(again.items).toBe(v.items);
  });

  it("clears pending permissions and marks cancellation when a turn is cancelled", () => {
    seq = 0;
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "ls_permission", requestId: "r1", title: "Run", options: [{ optionId: "a", name: "A", kind: "allow_once" }] }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "cancelled" }),
    ]);
    expect(v.permissions).toEqual([]);
    expect(v.items.at(-1)).toMatchObject({ kind: "turn-end", stopReason: "cancelled" });
    expect(v.state).toBe("idle");
  });

  it("confirms an optimistic message in place and flags failures", () => {
    seq = 0;
    let v = addOptimisticMessage(emptyView("s"), "c1", [text("from phone")], 500);
    expect(v.items[0]).toMatchObject({ id: "local-c1", pending: true });
    v = applyEvent(v, ev({ sessionUpdate: "user_message_chunk", messageId: "local-c1", content: text("from phone") }));
    expect(v.items).toHaveLength(1);
    expect(v.items[0]).toMatchObject({ id: "local-c1", blocks: [text("from phone")] });
    expect(v.items[0]).not.toHaveProperty("pending", true);
    const failed = markMessageFailed(addOptimisticMessage(emptyView("s"), "c2", [text("x")]), "c2");
    expect(failed.items[0]).toMatchObject({ failed: true, pending: false });
  });

  it("shows a queued message that was sent now as said, until the agent's own copy takes its place", () => {
    seq = 0;
    let v = addOptimisticMessage(emptyView("s"), "c3", [text("look at main only")], 500, true);
    expect(v.items[0]).toMatchObject({ id: "local-c3", pending: true, accepted: true });
    v = applyEvent(v, ev({ sessionUpdate: "user_message_chunk", messageId: "local-c3", content: text("look at main only") }));
    // Replaced, not said twice.
    expect(v.items).toHaveLength(1);
    expect(v.items[0]).toMatchObject({ id: "local-c3", blocks: [text("look at main only")], ts: 500 });
    expect(v.items[0]).not.toHaveProperty("accepted");
  });

  it("reports handoffs after the initial driver, and applies config, commands and usage", () => {
    seq = 0;
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_driver", driver: "desktop" }),
      ev({ sessionUpdate: "ls_driver", driver: "remote" }),
      ev({
        sessionUpdate: "ls_config",
        options: [
          { id: "model", name: "Model", category: "model", current: "opus", values: [{ value: "opus", name: "Opus" }] },
          { id: "mode", name: "Mode", category: "mode", current: "default", values: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
        ],
      }),
      ev({ sessionUpdate: "current_mode_update", currentModeId: "plan" }),
      ev({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact context" }] }),
      ev({ sessionUpdate: "usage_update", usedTokens: 1200, contextWindow: 200000 }),
      ev({ sessionUpdate: "session_info_update", title: "Fix login" }),
    ]);
    expect(kinds(v.items)).toEqual(["driver"]);
    expect(v.items[0]).toMatchObject({ driver: "remote" });
    expect(v.driver).toBe("remote");
    expect(v.modeId).toBe("plan");
    expect(v.config.find((o) => o.id === "mode")?.current).toBe("plan");
    expect(v.commands).toEqual([{ name: "compact", description: "Compact context" }]);
    expect(v.usage).toEqual({ usedTokens: 1200, contextWindow: 200000 });
    expect(v.title).toBe("Fix login");
  });

  it("shows errors and notices as their own items", () => {
    seq = 0;
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_error", code: "turn_failed", message: "Claude 鉴权失败", hint: "run claude /login" }),
      ev({ sessionUpdate: "ls_notice", level: "warning", title: "Context almost full" }),
    ]);
    expect(kinds(v.items)).toEqual(["error", "notice"]);
    expect(v.items[0]).toMatchObject({ message: "Claude 鉴权失败", hint: "run claude /login" });
  });

  it("nests a sub-agent's work under the call that spawned it", () => {
    seq = 0;
    let v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({
        sessionUpdate: "tool_call",
        toolCallId: "task",
        title: "Agent: audit",
        kind: "other",
        status: "in_progress",
        detail: { type: "subagent", action: "spawn", task: "audit", agentType: "Explore" },
      }),
      ev({ sessionUpdate: "agent_message_chunk", parentToolCallId: "task", messageId: "c1", content: text("Looking") }),
      ev({ sessionUpdate: "tool_call", parentToolCallId: "task", toolCallId: "r1", title: "Read a.ts", kind: "read", status: "in_progress" }),
      ev({ sessionUpdate: "tool_call_update", parentToolCallId: "task", toolCallId: "r1", status: "completed" }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("Waiting on the audit") }),
    ]);
    expect(kinds(v.items)).toEqual(["tool", "agent"]);
    const task = v.items[0] as Extract<TimelineItem, { kind: "tool" }>;
    expect(kinds(task.sub!.items)).toEqual(["agent", "tool"]);
    expect(task.sub!.items[1]).toMatchObject({ id: "r1", status: "completed" });
    expect(task.sub!.items[0]).toMatchObject({ streaming: false });

    v = applyEvent(v, ev({ sessionUpdate: "tool_call_update", toolCallId: "task", status: "completed" }));
    expect((v.items[0] as Extract<TimelineItem, { kind: "tool" }>).sub!.items.length).toBe(2);
  });

  it("keeps child work that arrives before its parent call", () => {
    seq = 0;
    let v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "tool_call", parentToolCallId: "p", toolCallId: "c", title: "grep", kind: "search", status: "completed" }),
    ]);
    expect(v.items[0]).toMatchObject({ id: "p", kind: "tool", detail: { type: "subagent" } });
    v = applyEvent(v, ev({ sessionUpdate: "tool_call", toolCallId: "p", title: "Agent: x", kind: "other", status: "in_progress" }));
    expect((v.items[0] as Extract<TimelineItem, { kind: "tool" }>).sub!.items.map((i) => i.id)).toEqual(["c"]);
  });

  it("routes workflow grandchildren into their agent instead of creating duplicate cards on the main timeline", () => {
    seq = 0;
    const v = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "tool_call", toolCallId: "workflow", title: "Research", kind: "other", status: "in_progress", detail: { type: "subagent", action: "spawn", workflow: { state: "running" } } }),
      ev({ sessionUpdate: "tool_call", toolCallId: "worker", parentToolCallId: "workflow", title: "Worker", kind: "other", status: "in_progress", detail: { type: "subagent", action: "spawn" } }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", parentToolCallId: "worker", content: text("Found a source") }),
      ev({ sessionUpdate: "tool_call", toolCallId: "read", parentToolCallId: "worker", title: "Read", kind: "read", status: "in_progress" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "read", parentToolCallId: "worker", status: "completed" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "worker", parentToolCallId: "workflow", status: "completed" }),
    ]);
    expect(v.items.map((item) => item.id)).toEqual(["workflow"]);
    expect(findTool(v, "workflow")?.sub?.items.map((item) => item.id)).toEqual(["worker"]);
    expect(findTool(v, "worker")).toMatchObject({ status: "completed", sub: { items: [
      { id: "m1", text: "Found a source", streaming: false }, { id: "read", status: "completed" },
    ] } });
  });
});

describe("history in pages", () => {
  function session(): SessionEvent[] {
    seq = 0;
    return [
      ev({ sessionUpdate: "ls_config", options: [] }),
      ev({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("first") }),
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "agent_thought_chunk", messageId: "t1", content: text("hm") }),
      ev({ sessionUpdate: "agent_thought_chunk", messageId: "t1", content: text("m") }),
      ev({ sessionUpdate: "ls_message_done", messageId: "t1", role: "thought" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read a.ts", kind: "read", status: "in_progress", rawInput: { path: "a.ts" } }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "c1", appendOutput: "line 1\n" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "c1", appendOutput: "line 2\n" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: text("ok") }] }),
      ev({ sessionUpdate: "tool_call", toolCallId: "task", title: "Explore", kind: "other", status: "in_progress", detail: { type: "subagent", action: "spawn" } }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "sub1", content: text("looking"), parentToolCallId: "task" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "sub-c", title: "Grep", kind: "search", status: "in_progress", parentToolCallId: "task" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "sub-c", status: "completed", parentToolCallId: "task" }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "sub1", content: text(" done"), parentToolCallId: "task" }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "task", status: "completed" }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("All ") }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("good") }),
      ev({ sessionUpdate: "ls_message_done", messageId: "m1", role: "agent" }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }),
      ev({ sessionUpdate: "user_message_chunk", messageId: "u2", content: text("second") }),
      ev({ sessionUpdate: "user_message_chunk", messageId: "u2", content: text(" part") }),
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: text("Sure") }),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "cancelled" }),
    ];
  }

  /** What the host sends for a window starting after `cut`: the later events only. */
  const from = (events: SessionEvent[], cut: number) => applyEvents(startWindow(emptyView("s"), cut), events.slice(cut));

  it("shows the same timeline wherever the page boundary falls", () => {
    const events = session();
    const whole = applyEvents(emptyView("s"), events);
    for (let cut = 1; cut < events.length; cut++) {
      const windowed = from(events, cut);
      expect(windowed.startSeq).toBe(cut);
      const joined = prependEvents(windowed, events.slice(0, cut), 0);
      // (A thought cut off by the boundary ends at the boundary: its duration is the one approximation.)
      const comparable = (items: TimelineItem[]) => items.map((item) => (item.kind === "thought" ? { ...item, endedTs: undefined } : item));
      expect(comparable(joined.items), `cut after event ${cut}`).toEqual(comparable(whole.items));
      expect(joined.index).toEqual(whole.index);
      expect(joined).toMatchObject({ startSeq: 0, lastSeq: whole.lastSeq, turnActive: false });
    }
  });

  it("adds pages one after another", () => {
    const events = session();
    const whole = applyEvents(emptyView("s"), events);
    let view = from(events, 20);
    view = prependEvents(view, events.slice(9, 20), 9);
    expect(view.startSeq).toBe(9);
    view = prependEvents(view, events.slice(0, 9), 0);
    expect(view.items).toEqual(whole.items);
  });

  it("starts over when the host's backlog skips ahead, keeping unsent messages", () => {
    const events = session();
    let view = applyEvents(emptyView("s"), events.slice(0, 6));
    view = addOptimisticMessage(view, "c9", [text("not sent yet")]);
    const skipped = startWindow(view, 20);
    expect(skipped).toMatchObject({ lastSeq: 0, startSeq: 20 });
    expect(skipped.items).toMatchObject([{ id: "local-c9", pending: true }]);
    // A backlog that continues from what the view has changes nothing.
    expect(startWindow(view, view.lastSeq)).toBe(view);
    // One that starts before it: the host's log is behind the view (its state was reset), so the view starts over too.
    expect(startWindow(view, 3)).toMatchObject({ lastSeq: 0, startSeq: 3 });
  });
});

describe("async questions", () => {
  const question = { id: JSON.stringify(["request_user_input_async", "call_06bc", 0]), title: "文字是否还会明显先于背景变化？", options: ["已经同步", "仍然文字先变"] };

  it("stay on the agent's message once it is done", () => {
    seq = 0;
    const view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "agent_message_chunk", messageId: "call_06bc", content: text("文字是否还会明显先于背景变化？") }),
      ev({ sessionUpdate: "ls_message_done", messageId: "call_06bc", role: "agent", questions: [question] }),
    ]);
    expect(view.items[0]).toMatchObject({ kind: "agent", streaming: false, questions: [question] });
  });

  it("are answered in the very words Codex Desktop writes, and the answer names them", () => {
    // Desktop's own reply in the same thread, byte for byte.
    const desktop = '<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"call_06bc\\",0]","question":"文字是否还会明显先于背景变化？","answer":"已经同步"}]\n</send_user_message_question_reply>\n';
    expect(asyncQuestionReply([{ question, answer: "已经同步" }])).toBe(desktop);
    expect(answeredQuestions(desktop)).toEqual([[question.id, "已经同步"]]);
    expect(answeredQuestions("已经同步")).toEqual([]);
    expect(answeredQuestions("<send_user_message_question_reply>\nnot json\n</send_user_message_question_reply>")).toEqual([]);
  });
});

describe("Codex automation & heartbeat message formatting", () => {
  it("parses <heartbeat> and <codex_automation_message> envelopes and strips agent <heartbeat> blocks", async () => {
    const { automationMessage, cleanAgentHeartbeatText, userMessageText } = await import("../src/user-message.js");
    const heartbeatBlocks = [
      text(
        "<heartbeat>\n<automation_id>daily-check</automation_id>\n<current_time_iso>2026-10-15T09:00:00Z</current_time_iso>\n<instructions>\nCheck CI status and summarize failures.\n</instructions>\n</heartbeat>",
      ),
    ];
    expect(automationMessage(heartbeatBlocks)).toEqual({
      kind: "heartbeat",
      automationId: "daily-check",
      timeIso: "2026-10-15T09:00:00Z",
      instructions: "Check CI status and summarize failures.",
    });
    expect(userMessageText(heartbeatBlocks)).toBe("Check CI status and summarize failures.");

    const agentWithHeartbeat =
      "All checks passed on main.\n<heartbeat><decision>notify</decision><message>All checks passed.</message></heartbeat>";
    expect(cleanAgentHeartbeatText(agentWithHeartbeat)).toEqual({
      text: "All checks passed on main.",
      heartbeat: {
        automationId: undefined,
        decision: "notify",
        message: "All checks passed.",
      },
    });

    const agentOnlyHeartbeat =
      "<heartbeat><decision>notify</decision><message>Daily summary ready.</message></heartbeat>";
    expect(cleanAgentHeartbeatText(agentOnlyHeartbeat)).toEqual({
      text: "Daily summary ready.",
      heartbeat: {
        automationId: undefined,
        decision: "notify",
        message: "Daily summary ready.",
      },
    });
  });

  it("replaces agent message and thought text cleanly when replace is true, including across history pages", () => {
    seq = 0;
    const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
    const e1 = ev({ sessionUpdate: "agent_thought_chunk", messageId: "m1", content: text("draft ") }, 1000);
    const e2 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: image }, 1005);
    const e3 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("partial ") }, 1010);
    const e4 = ev({ sessionUpdate: "agent_thought_chunk", messageId: "m1", content: text("final thought"), replace: true }, 1020);
    const e5 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("clean answer"), replace: true }, 1030);
    const e6 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("!") }, 1040);
    const e7 = ev({ sessionUpdate: "tool_call", toolCallId: "sub1", title: "Sub", kind: "other", status: "in_progress", detail: { type: "subagent", action: "spawn" } }, 1050);
    const e8 = ev({ sessionUpdate: "agent_message_chunk", parentToolCallId: "sub1", messageId: "sm1", content: text("old") }, 1060);
    const e9 = ev({ sessionUpdate: "agent_message_chunk", parentToolCallId: "sub1", messageId: "sm1", content: text("new"), replace: true }, 1070);

    const view = applyEvents(emptyView("s"), [e1, e2, e3, e4, e5, e6, e7, e8, e9]);
    expect(view.items[0]).toMatchObject({ kind: "thought", id: "thought:m1", text: "final thought", ts: 1000 });
    expect(view.items[1]).toMatchObject({ kind: "agent", id: "m1", text: "clean answer!", attachments: [image], ts: 1005 });
    expect(findTool(view, "sub1")?.sub?.items[0]).toMatchObject({ kind: "agent", id: "sm1", text: "new" });

    // Prepending an earlier page before a replacement chunk must not concatenate superseded chunks.
    let later = startWindow(emptyView("s"), 3);
    later = applyEvents(later, [e4, e5, e6]);
    const joined = prependEvents(later, [e1, e2, e3], 0);
    expect(joined.items[0]).toMatchObject({ kind: "thought", id: "thought:m1", text: "final thought", ts: 1000 });
    expect(joined.items[1]).toMatchObject({ kind: "agent", id: "m1", text: "clean answer!", attachments: [image], ts: 1005 });
  });

  it("honors tool replaceOutput across history page joins without duplicating superseded output", () => {
    seq = 0;
    const e1 = ev({ sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "Run build", kind: "execute", status: "in_progress" }, 1000);
    const e2 = ev({ sessionUpdate: "tool_call_update", toolCallId: "cmd-1", appendOutput: "partial stream\n" }, 1010);
    const e3 = ev({ sessionUpdate: "tool_call_update", toolCallId: "cmd-1", replaceOutput: "authoritative final\n", status: "completed" }, 1020);
    const e4 = ev({ sessionUpdate: "tool_call_update", toolCallId: "cmd-1", appendOutput: "tail\n" }, 1030);

    const later = applyEvents(startWindow(emptyView("s"), 2), [e3, e4]);
    const joined = prependEvents(later, [e1, e2], 0);
    expect(findTool(joined, "cmd-1")).toMatchObject({
      title: "Run build",
      toolKind: "execute",
      output: "authoritative final\ntail\n",
      ts: 1000,
    });
  });

  it("keeps failed sends between older replayed history and later successful turns without a retry", () => {
    seq = 0;
    // Hydrated failed outbox messages arrive before any server history.
    let view = markMessageFailed(addOptimisticMessage(emptyView("s"), "draft-1", [text("first failed")], 500), "draft-1");
    view = markMessageFailed(addOptimisticMessage(view, "draft-2", [text("second failed")], 600), "draft-2");

    const history = [
      ev({ sessionUpdate: "user_message_chunk", messageId: "u1", content: text("older question") }, 100),
      ev({ sessionUpdate: "ls_turn", state: "started" }, 101),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "a1", content: text("older answer") }, 102),
      ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" }, 103),
    ];
    view = applyEvents(view, history);

    // This history predates both local attempts.
    expect(view.items.map((item) => item.id)).toEqual(["u1", "a1", "local-draft-1", "local-draft-2"]);
    expect(view.turnBreaks).toEqual(["a1"]);

    // The second draft is confirmed in place; its reply follows, without moving the first failure.
    view = applyEvent(view, ev({ sessionUpdate: "user_message_chunk", messageId: "local-draft-2", content: text("second failed") }, 700));
    view = applyEvent(view, ev({ sessionUpdate: "agent_message_chunk", messageId: "answer-2", content: text("Reply to second") }, 710));
    expect(view.items.map((item) => item.id)).toEqual(["u1", "a1", "local-draft-1", "local-draft-2", "answer-2"]);
    expect(view.index).toEqual({ u1: 0, a1: 1, "local-draft-1": 2, "local-draft-2": 3, "answer-2": 4 });
    expect(view.items[2]).toMatchObject({ failed: true, ts: 500 });

    // A replacement window contains newer history; the older failure stays above it.
    const windowed = startWindow(view, 50);
    const replayed = applyEvents(windowed, [
      { sessionId: "s", seq: 51, ts: 800, update: { sessionUpdate: "agent_message_chunk", messageId: "a2", content: text("newer turn") } },
    ]);
    expect(replayed.items.map((item) => item.id)).toEqual(["local-draft-1", "a2"]);
    const full = prependEvents(replayed, [{ sessionId: "s", seq: 50, ts: 400, update: { sessionUpdate: "agent_message_chunk", messageId: "older", content: text("Old reply") } }], 49);
    expect(full.items.map(it => it.id)).toEqual(["older", "local-draft-1", "a2"]);
  });

  it("replays large event batches in linear time while keeping the input view immutable", () => {
    seq = 0;
    const events: SessionEvent[] = [];
    for (let turn = 0; turn < 200; turn += 1) {
      events.push(ev({ sessionUpdate: "user_message_chunk", messageId: `u-${turn}`, content: text(`prompt ${turn}`) }));
      events.push(ev({ sessionUpdate: "ls_turn", state: "started", turnId: `t-${turn}` }));
      for (let c = 0; c < 10; c += 1) {
        events.push(ev({ sessionUpdate: "agent_message_chunk", messageId: `a-${turn}`, content: text(`chunk-${c} `) }));
      }
      events.push(ev({ sessionUpdate: "tool_call", toolCallId: `tool-${turn}`, title: "Run", kind: "execute", status: "in_progress" }));
      events.push(ev({ sessionUpdate: "tool_call_update", toolCallId: `tool-${turn}`, appendOutput: "ok\n", status: "completed" }));
      events.push(ev({ sessionUpdate: "ls_turn", state: "ended", turnId: `t-${turn}`, stopReason: "end_turn" }));
    }
    const base = applyEvents(emptyView("s"), events.slice(0, 15));
    const baseSnapshot = base.items.slice();
    const baseLastSeq = base.lastSeq;

    const started = performance.now();
    const batched = applyEvents(base, events.slice(15));
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(500);
    expect(base.items).toEqual(baseSnapshot);
    expect(base.lastSeq).toBe(baseLastSeq);
    expect(batched.lastSeq).toBe(events.at(-1)!.seq);
    expect(batched.items).toHaveLength(600);
    expect(batched.items[0]).toBe(base.items[0]);
    expect(batched.turnBreaks).toHaveLength(200);
  });

  it("isolates subagent plan, ls_error, and ls_notice under parent.sub without overwriting root planId", () => {
    seq = 0;
    const view = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t1" }, 1000),
      ev({
        sessionUpdate: "plan",
        explanation: "Root plan",
        entries: [{ content: "Root step", priority: "high", status: "in_progress" }],
      }, 1001),
      ev({ sessionUpdate: "tool_call", toolCallId: "sub-1", title: "Subagent", kind: "other", status: "in_progress" }, 1002),
      ev({
        sessionUpdate: "plan",
        parentToolCallId: "sub-1",
        explanation: "Sub plan",
        entries: [{ content: "Sub step", priority: "medium", status: "pending" }],
      }, 1003),
      ev({
        sessionUpdate: "ls_notice",
        parentToolCallId: "sub-1",
        level: "warning",
        title: "Subagent warning",
      }, 1004),
      ev({
        sessionUpdate: "ls_error",
        parentToolCallId: "sub-1",
        code: "turn_failed",
        message: "Subagent error",
        retryable: true,
      }, 1005),
      ev({
        sessionUpdate: "plan",
        explanation: "Root plan updated",
        entries: [{ content: "Root step", priority: "high", status: "completed" }],
      }, 1006),
    ]);

    expect(kinds(view.items)).toEqual(["plan", "tool"]);
    expect(view.items[0]).toMatchObject({
      kind: "plan",
      explanation: "Root plan updated",
      entries: [{ content: "Root step", status: "completed" }],
    });
    const parent = findTool(view, "sub-1");
    expect(parent?.sub?.items.map((item) => item.kind)).toEqual(["plan", "notice", "error"]);
    expect(parent?.sub?.items[0]).toMatchObject({
      kind: "plan",
      explanation: "Sub plan",
      entries: [{ content: "Sub step", status: "pending" }],
    });
    expect(parent?.sub?.items[1]).toMatchObject({ kind: "notice", level: "warning", title: "Subagent warning" });
    expect(parent?.sub?.items[2]).toMatchObject({ kind: "error", code: "turn_failed", message: "Subagent error", retryable: true });
  });

  it("appends tool_call_update content when appendContent is true, including across prependEvents page boundaries", () => {
    seq = 0;
    const c1 = { type: "content" as const, content: text("part 1") };
    const c2 = { type: "content" as const, content: text("part 2") };
    const c3 = { type: "content" as const, content: text("part 3") };

    const live = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Stream", kind: "other", status: "in_progress", content: [c1] }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "t1", content: [c2], appendContent: true }),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "t1", content: [c3], appendContent: true }),
    ]);
    expect(findTool(live, "t1")?.content).toEqual([c1, c2, c3]);

    // Paging boundary: e1+e2 in older page, e3 (appendContent) in newer page.
    seq = 0;
    const e1 = ev({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Paged", kind: "other", status: "in_progress", content: [c1] }, 1000);
    const e2 = ev({ sessionUpdate: "tool_call_update", toolCallId: "t2", content: [c2], appendContent: true }, 1010);
    const e3 = ev({ sessionUpdate: "tool_call_update", toolCallId: "t2", content: [c3], appendContent: true, status: "completed" }, 1020);
    const later = applyEvents(startWindow(emptyView("s"), 2), [e3]);
    const joined = prependEvents(later, [e1, e2], 0);
    expect(findTool(joined, "t2")?.content).toEqual([c1, c2, c3]);
  });

  it("removes retracted stream drafts cleanly and tracks incomplete messages across page boundaries", () => {
    seq = 0;
    const e1 = ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t1" }, 1000);
    const e2 = ev({ sessionUpdate: "agent_thought_chunk", messageId: "r1", content: text("aborted thought") }, 1005);
    const e3 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m-draft", content: text("所以我对这轮实验的结论是：**针对") }, 1010);
    const e4 = ev({ sessionUpdate: "agent_thought_chunk", messageId: "r1", content: text(""), replace: true }, 1015);
    const e5 = ev({ sessionUpdate: "ls_message_done", messageId: "r1", role: "thought" }, 1016);
    const e6 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m-draft", content: text(""), replace: true }, 1020);
    const e7 = ev({ sessionUpdate: "ls_message_done", messageId: "m-draft", role: "agent" }, 1021);
    const e8 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m-final", phase: "final_answer", content: text("对，推荐的单人 windows_activity") }, 1030);
    const e9 = ev({ sessionUpdate: "ls_message_done", messageId: "m-final", role: "agent", phase: "final_answer" }, 1040);
    const e10 = ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "end_turn" }, 1050);

    const all = [e1, e2, e3, e4, e5, e6, e7, e8, e9, e10];
    const whole = applyEvents(emptyView("s"), all);
    expect(whole.items).toEqual([
      {
        kind: "agent",
        id: "m-final",
        phase: "final_answer",
        text: "对，推荐的单人 windows_activity",
        attachments: undefined,
        streaming: false,
        ts: 1030,
      },
    ]);

    // Retracted items stay removed and completed items clear `incomplete` regardless of where a page boundary cuts.
    for (let cut = 1; cut < all.length; cut += 1) {
      const later = applyEvents(startWindow(emptyView("s"), cut), all.slice(cut));
      const joined = prependEvents(later, all.slice(0, cut), 0);
      expect(joined.items, `cut after ${cut}`).toEqual(whole.items);
    }

    // An uncommitted stream settled by turn end without `ls_message_done` is marked `incomplete: true`.
    seq = 0;
    const legacy = applyEvents(emptyView("s"), [
      ev({ sessionUpdate: "ls_turn", state: "started", turnId: "t2" }, 2000),
      ev({ sessionUpdate: "agent_message_chunk", messageId: "m-orphan", content: text("truncated draft") }, 2010),
      ev({ sessionUpdate: "ls_turn", state: "ended", turnId: "t2", stopReason: "end_turn" }, 2020),
    ]);
    expect(legacy.items[0]).toMatchObject({ kind: "agent", id: "m-orphan", streaming: false, incomplete: true });
  });

  it("preserves replace/append/orphan-retract pagination metadata across JSON snapshot round-trips", () => {
    seq = 0;
    const c1 = { type: "content" as const, content: text("part 1") };
    const c2 = { type: "content" as const, content: text("part 2") };
    const e1 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m-rep", content: text("old prefix ") }, 1000);
    const e2 = ev({ sessionUpdate: "tool_call", toolCallId: "t-out", title: "Run", kind: "execute", status: "in_progress", content: [c1] }, 1005);
    const e3 = ev({ sessionUpdate: "tool_call_update", toolCallId: "t-out", appendOutput: "stale-line\n" }, 1006);
    const e4 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m-retract", content: text("ghost draft") }, 1008);
    // Page boundary here (seq 4): later page replaces text, replaces output, appends content, and retracts m-retract.
    const e5 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m-rep", content: text("final text"), replace: true }, 1010);
    const e6 = ev({ sessionUpdate: "tool_call_update", toolCallId: "t-out", replaceOutput: "fresh-only\n", content: [c2], appendContent: true, status: "completed" }, 1015);
    const e7 = ev({ sessionUpdate: "agent_message_chunk", messageId: "m-retract", content: text(""), replace: true }, 1020);
    const e8 = ev({ sessionUpdate: "ls_message_done", messageId: "m-retract", role: "agent" }, 1021);

    const later = applyEvents(startWindow(emptyView("s"), 4), [e5, e6, e7, e8]);
    // Simulate cold restart by round-tripping through JSON (which previously wiped WeakSet/WeakMap metadata!).
    const hydrated = JSON.parse(JSON.stringify(later)) as typeof later;
    const joined = prependEvents(hydrated, [e1, e2, e3, e4], 0);

    // Replaced message must not prepend "old prefix "; retracted draft must not resurrect;
    // replaced tool output must not prepend "stale-line\n"; appended content must combine [c1, c2].
    expect(joined.items.map((it) => it.id)).toEqual(["m-rep", "t-out"]);
    expect(joined.items[0]).toMatchObject({ kind: "agent", id: "m-rep", text: "final text" });
    expect(findTool(joined, "t-out")).toMatchObject({
      output: "fresh-only\n",
      content: [c1, c2],
      status: "completed",
    });

    // Legacy snapshot without `pageMeta` still prepends cleanly without crashing.
    const legacySnapshot = JSON.parse(JSON.stringify(later)) as typeof later;
    delete legacySnapshot.pageMeta;
    expect(() => prependEvents(legacySnapshot, [e1, e2], 0)).not.toThrow();
  });
});

