import { describe, expect, it } from "vitest";
import type { TimelineItem } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import { sessionNeedsAttention } from "../src/core/session-tree";
import { computeSubagentPillKey } from "../src/features/session/SessionComposer";
import { sessionActivity } from "../src/features/shell/shell-helpers";

const session: SessionSummary = {
  id: "claude:5b22776b", nativeId: "5b22776b", agent: "claude", cwd: "/work", state: "running",
  pendingPermissions: 0, createdAt: 1, updatedAt: 1, lastSeq: 0, archived: false,
};

type Tool = Extract<TimelineItem, { kind: "tool" }>;
const spawn = (id: string, patch: Partial<Tool> = {}): Tool => ({
  kind: "tool", id, title: `Agent: ${id}`, toolKind: "other", status: "completed", content: [], output: "", ts: 1,
  detail: { type: "subagent", action: "spawn", name: id }, ...patch,
});

describe("session state on the desktop lists", () => {
  it("shows no live colour for a session whose computer can't be reached: it is offline, grey", () => {
    expect(sessionActivity(session, "zh")).toMatchObject({ kind: "running" });
    expect(sessionActivity(session, "zh", false)).toEqual({ kind: "neutral", label: "离线" });
    expect(sessionActivity({ ...session, state: "waiting" }, "zh", false)).toEqual({ kind: "neutral", label: "离线" });
  });

  it("follows the phone's rule: offline and unconfirmed get a grey dot, idle gets nothing", () => {
    expect(sessionActivity({ ...session, state: "offline" }, "en")).toEqual({ kind: "neutral", label: "Offline" });
    expect(sessionActivity({ ...session, state: "unknown" }, "zh")).toEqual({ kind: "neutral", label: "离线" });
    expect(sessionActivity({ ...session, state: "idle" }, "zh")).toBeUndefined();
    expect(sessionActivity({ ...session, state: "error" }, "zh")).toEqual({ kind: "danger", label: "出错" });
    expect(sessionActivity({ ...session, asyncQuestions: [{ id: "q", question: "?" }] } as SessionSummary, "zh")).toEqual({ kind: "waiting", label: "等你回答" });
  });

  it("uses the shared attention rule (a pending request counts, as on the dock badge)", () => {
    expect(sessionNeedsAttention({ ...session, state: "running", pendingPermissions: 1 })).toBe(true);
    expect(sessionNeedsAttention(session)).toBe(false);
  });
});

describe("sub-agent pill from the timeline", () => {
  it("counts nested agents once and running ones by the phone's rule", () => {
    const inner = spawn("inner", { status: "in_progress" });
    const outer = spawn("outer", {
      status: "in_progress",
      sub: { sessionId: "s", lastSeq: 0, startSeq: 0, items: [inner], index: { inner: 0 }, permissions: [], config: [], commands: [], state: "idle", turnActive: false },
    });
    // A finished one whose record says completed; a launch that failed.
    const done = spawn("done", { detail: { type: "subagent", action: "spawn", name: "done", state: "completed" }, status: "in_progress" });
    const failed = spawn("failed", { status: "failed" });
    const key = computeSubagentPillKey([outer, done, failed]);
    const [count, running] = key.split("\u0000");
    expect(Number(count)).toBe(4);
    expect(Number(running)).toBe(2);
  });
});
