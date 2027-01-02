import { describe, expect, it } from "vitest";
import type { SessionEvent, SessionGoal, SessionUpdate, SubagentInfo } from "@linkshell/wire";
import { goalBar, goalDoneKey } from "../src/goal.js";
import { sessionSubagents, subagentCounts } from "../src/subagents.js";
import { applyEvents, emptyView } from "../src/timeline.js";

let seq = 0;
const ev = (update: SessionUpdate, ts = 1_000 + seq * 10): SessionEvent => ({ sessionId: "claude:s", seq: ++seq, ts, update });

describe("driver changes in the timeline", () => {
  it("shows no handoff when LinkShell's own agent process closes (older hosts report it as a release)", () => {
    seq = 0;
    const view = applyEvents(emptyView("claude:s"), [
      ev({ sessionUpdate: "ls_driver", driver: "remote" }),
      ev({ sessionUpdate: "ls_driver", driver: "none" }),
      ev({ sessionUpdate: "ls_driver", driver: "remote" }),
    ]);
    expect(view.items.filter((item) => item.kind === "driver")).toEqual([]);
    expect(view.driver).toBe("remote");
  });

  it("shows the terminal taking the session and giving it back", () => {
    seq = 0;
    const view = applyEvents(emptyView("claude:s"), [
      ev({ sessionUpdate: "ls_driver", driver: "remote" }),
      ev({ sessionUpdate: "ls_driver", driver: "desktop" }),
      ev({ sessionUpdate: "ls_driver", driver: "none" }),
    ]);
    expect(view.items.flatMap((item) => (item.kind === "driver" ? [item.driver] : []))).toEqual(["desktop", "none"]);
  });
});

describe("a session's sub-agents: one list, one count", () => {
  const spawn = (id: string, task: string, ts: number, parent?: string): SessionEvent => ev({
    sessionUpdate: "tool_call", toolCallId: id, title: task, kind: "other", status: "in_progress",
    detail: { type: "subagent", action: "spawn", name: task, task: "general-purpose", nativeSessionId: id.replace("acp:subagent:", ""), canCancel: true, state: "running" },
    ...(parent ? { parentToolCallId: parent } : {}),
  }, ts);

  it("lists what the timeline shows when the computer's list is empty or not fetched", () => {
    seq = 0;
    const view = applyEvents(emptyView("claude:s"), [
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      spawn("acp:subagent:ac81", "Review detached-bridge commit", 2_000),
      spawn("acp:subagent:a6ba", "Audit desktop update paths", 3_000),
    ]);
    const list = sessionSubagents(view, []);
    expect(list.map((entry) => [entry.toolCallId, entry.name, entry.running])).toEqual([
      ["acp:subagent:a6ba", "Audit desktop update paths", true],
      ["acp:subagent:ac81", "Review detached-bridge commit", true],
    ]);
    // The number above the composer is the list's.
    expect(subagentCounts(view, [], { total: 2, running: 2 })).toEqual({ total: 2, running: 2 });
    expect(sessionSubagents(view, undefined)).toHaveLength(2);
  });

  it("joins the computer's records with the timeline, each agent once, the timeline's newer state winning", () => {
    seq = 0;
    const view = applyEvents(emptyView("claude:s"), [
      spawn("a", "First", 2_000),
      ev({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", detail: { type: "subagent", action: "spawn", name: "First", state: "completed" } }),
      spawn("b", "Nested", 2_500, "a"),
    ]);
    const records: SubagentInfo[] = [
      { toolCallId: "a", task: "First", running: true, startedAt: 2_000 },
      { toolCallId: "old", task: "Earlier, out of the loaded history", running: false, startedAt: 500 },
    ];
    const list = sessionSubagents(view, records);
    expect(list.map((entry) => [entry.toolCallId, entry.running, entry.parentToolCallId])).toEqual([
      ["b", true, "a"],
      ["a", false, undefined],
      ["old", false, undefined],
    ]);
    // A fetched list counts from the same entries (not the host's separate tally).
    expect(subagentCounts(view, records, { total: 9, running: 9 })).toEqual({ total: 3, running: 1 });
    // Before the list is fetched, the host's live count.
    expect(subagentCounts(view, undefined, { total: 9, running: 9 })).toEqual({ total: 9, running: 9 });
  });
});

describe("the goal above the composer", () => {
  const goal = (status: SessionGoal["status"]): SessionGoal => ({ objective: "测试全部通过", status, iterations: 3 });
  it("shows the goal while it is worked on, a closable note once met, and nothing once closed", () => {
    expect(goalBar(undefined)).toBeUndefined();
    expect(goalBar(null)).toBeUndefined();
    expect(goalBar(goal("active"))).toBe("goal");
    expect(goalBar(goal("blocked"))).toBe("goal");
    expect(goalBar(goal("complete"))).toBe("done");
    expect(goalBar(goal("complete"), true)).toBeUndefined();
    expect(goalDoneKey("s", goal("complete"))).not.toBe(goalDoneKey("s", { ...goal("complete"), iterations: 4 }));
  });
});
