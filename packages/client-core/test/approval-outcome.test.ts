import { describe, expect, it } from "vitest";
import type { PermissionOption, SessionEvent, SessionUpdate } from "@linkshell/wire";
import { describeFailures, describeSteps, tallySteps, type Step } from "../src/steps.js";
import { applyEvents, emptyView, findTool } from "../src/timeline.js";
import { exitResult, toolLabel, toolLabelText, toolOutcome } from "../src/tool-labels.js";

let seq = 0;
const ev = (update: SessionUpdate, ts = 1_000 + seq * 10): SessionEvent => ({ sessionId: "s", seq: ++seq, ts, update });
const options: PermissionOption[] = [
  { optionId: "allow-once", name: "Yes", kind: "allow_once" },
  { optionId: "reject", name: "No", kind: "reject_once" },
];
/** A command waiting for approval, as a real host logged it. */
const asked = (status: "pending" | "in_progress" = "pending") => [
  ev({ sessionUpdate: "ls_turn", state: "started" }),
  ev({ sessionUpdate: "tool_call", toolCallId: "t", title: "Run echo hi", kind: "execute", status, rawInput: { command: "echo hi" } }),
  ev({ sessionUpdate: "ls_permission", requestId: "r", toolCallId: "t", title: "Run echo hi", options }),
];
const run = (events: SessionEvent[]) => applyEvents(emptyView("s"), events);
const line = (events: SessionEvent[]) => toolLabelText(toolLabel(findTool(run(events), "t")!));

describe("a call that was never approved", () => {
  it("is not shown as run when the host stopped while it waited", () => {
    const events = [
      ...asked(),
      ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", reason: "cancelled" }),
      ev({ sessionUpdate: "ls_status", state: "idle", turnActive: false }, 1_700_000),
    ];
    const call = findTool(run(events), "t")!;
    expect(toolOutcome(call)).toBe("cancelled");
    expect(toolLabelText(toolLabel(call))).toBe("已取消 echo hi");
    expect(toolLabelText(toolLabel(call, "en"), {})).toBe("Cancelled echo hi");
    // No "用时": it never ran.
    expect(toolLabel(call).note).toBeUndefined();
    expect(exitResult(call)).toMatchObject({ ok: false, text: "已取消" });
  });

  it("is not shown as run or still waiting when a restarted host closed the request", () => {
    expect(line([...asked(), ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", reason: "host_restarted" })])).toBe("已取消 echo hi");
  });

  it("says it was refused when the agent never reports the refusal", () => {
    expect(line([...asked(), ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", optionId: "reject" }), ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" })])).toBe("已拒绝 echo hi");
    // A refusal the agent words as a plain failure stays a refusal.
    expect(line([...asked(), ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", optionId: "reject" }), ev({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed" })])).toBe("已拒绝 echo hi");
  });

  it("takes the agent's word when it reports the call running or finished", () => {
    const closed = [...asked("in_progress"), ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", reason: "expired" })];
    expect(toolOutcome(findTool(run([...closed, ev({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" })]), "t")!)).toBe("done");
    expect(toolOutcome(findTool(run([...closed, ev({ sessionUpdate: "tool_call", toolCallId: "t", title: "Run echo hi", kind: "execute", status: "completed" })]), "t")!)).toBe("done");
  });

  it("is left alone when approved, answered elsewhere, or asked again", () => {
    const done = () => ev({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" });
    expect(line([...asked(), ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", optionId: "allow-once" }), done()])).toBe("已运行 echo hi");
    expect(line([...asked(), ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", reason: "resolved_elsewhere" }), done()])).toBe("已运行 echo hi");
    const again = [...asked(), ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", reason: "cancelled" }), ev({ sessionUpdate: "ls_permission", requestId: "r2", toolCallId: "t", title: "Run echo hi", options })];
    expect(toolOutcome(findTool(run(again), "t")!)).toBe("pending");
  });

  it("isn't counted as work done, nor its proposed lines as changed", () => {
    const view = run([
      ev({ sessionUpdate: "ls_turn", state: "started" }),
      ev({ sessionUpdate: "tool_call", toolCallId: "t", title: "Edit a.ts", kind: "edit", status: "pending", content: [{ type: "diff", path: "/w/a.ts", oldText: "a\n", newText: "a\nb\n" }] }),
      ev({ sessionUpdate: "ls_permission", requestId: "r", toolCallId: "t", title: "Edit a.ts", options }),
      ev({ sessionUpdate: "ls_permission_resolved", requestId: "r", reason: "cancelled" }),
    ]);
    const tally = tallySteps(view.items.filter((item): item is Step => item.kind === "tool"));
    expect(tally).toMatchObject({ cancelled: 1, added: 0, removed: 0 });
    expect(describeSteps(tally)).toBe("1 个步骤");
    expect(describeFailures(tally)).toBe("（1 项已取消）");
  });
});
