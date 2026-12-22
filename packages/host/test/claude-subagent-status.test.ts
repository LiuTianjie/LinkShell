import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionUpdateSchema, type SessionUpdate } from "@linkshell/wire";
import { ClaudeActivity } from "../src/drivers/claude/activity.js";
import { AcpItemTracker, toHistory } from "../src/drivers/acp/mapper.js";
import { byTime, mergeByTime, readTranscript, transcriptTimes } from "../src/drivers/claude/transcript.js";
import { settledCalls } from "../src/drivers/settle.js";

// What a Claude session's sub-agents report, as a re-import reads it: every call ends once, under
// the one agent that made it, and an agent still working stays working. Shapes follow Claude Code
// 2.x transcripts: a fork's file starts with a copy of its parent's conversation (same line ids,
// same tool call ids), and a sub-agent's own file records a background launch only as text.

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

let clock = 0;
const at = () => new Date(Date.UTC(2026, 11, 22, 4, 0, clock++)).toISOString();
const line = (entry: Record<string, unknown>, sidechain = true) => JSON.stringify({ isSidechain: sidechain, sessionId: "s", cwd: "/w", timestamp: at(), ...entry });
const use = (uuid: string, id: string, name: string, input: Record<string, unknown>, sidechain = true) =>
  line({ type: "assistant", uuid, message: { id: `m-${uuid}`, role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] } }, sidechain);
const result = (uuid: string, id: string, text: string, extra: Record<string, unknown> = {}, sidechain = true) =>
  line({ type: "user", uuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] }, ...extra }, sidechain);
const prompt = (uuid: string, text: string, sidechain = true) => line({ type: "user", uuid, message: { role: "user", content: text } }, sidechain);
const done = (uuid: string, text: string, sidechain = true) =>
  line({ type: "assistant", uuid, message: { id: `m-${uuid}`, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } }, sidechain);
const notification = (uuid: string, call: string, status: string, report: string, sidechain = true) =>
  line({ type: "attachment", uuid, attachment: { type: "queued_command", commandMode: "task-notification",
    prompt: `<task-notification>\n<task-id>x</task-id>\n<tool-use-id>${call}</tool-use-id>\n<status>${status}</status>\n<result>${report}</result>\n</task-notification>` } }, sidechain);

function session(main: string[], children: Record<string, { meta: Record<string, unknown>; lines: string[] }>) {
  const dir = mkdtempSync(join(tmpdir(), "lsh-subagents-"));
  directories.push(dir);
  const path = join(dir, "s.jsonl");
  writeFileSync(path, main.map((entry) => `${entry}\n`).join(""));
  const sub = join(dir, "s", "subagents");
  mkdirSync(sub, { recursive: true });
  for (const [id, child] of Object.entries(children)) {
    writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify(child.meta));
    writeFileSync(join(sub, `agent-${id}.jsonl`), child.lines.map((entry) => `${entry}\n`).join(""));
  }
  return path;
}

/** What the driver's attach reads: the main transcript, the child files through ClaudeActivity, into history. */
function attach(path: string) {
  const nested: SessionUpdate[] = [];
  const activity = new ClaudeActivity({ locate: () => path, desktop: () => true, onUpdate: (update, ts) => {
    sessionUpdateSchema.parse(update);
    if (ts !== undefined) transcriptTimes.set(update, ts);
    nested.push(update);
  } });
  const transcript = readTranscript(path, { includeSubagents: false, onLine: (raw) => activity.observe(raw) });
  activity.poll();
  const underway: SessionUpdate[] = [];
  const history = toHistory(mergeByTime(transcript.updates, byTime(nested)), new AcpItemTracker(), (update) => transcriptTimes.get(update), underway);
  return { history, underway, nested, all: [...history.flatMap((item) => item.updates), ...underway] };
}

type Tool = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
const tools = (updates: SessionUpdate[]) => updates.filter((update): update is Tool => update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update");
const finalStatus = (updates: SessionUpdate[], id: string) => tools(updates).filter((update) => update.toolCallId === id && update.status).at(-1)?.status;
const parentsOf = (updates: SessionUpdate[], id: string) => new Set(tools(updates).filter((update) => update.toolCallId === id).map((update) => update.parentToolCallId));
const lastTurn = (updates: SessionUpdate[], parent: string) =>
  updates.filter((update): update is Extract<SessionUpdate, { sessionUpdate: "ls_turn" }> => update.sessionUpdate === "ls_turn" && update.parentToolCallId === parent).at(-1)?.state;

/** The main session runs a reviewer in the background; the reviewer reads a file, then forks itself. */
function forkingSession() {
  const main = [
    prompt("u1", "review it", false),
    use("a1", "call-reviewer", "Agent", { description: "review", prompt: "review it", subagent_type: "general-purpose", run_in_background: true }, false),
    result("r1", "call-reviewer", "Async agent launched successfully.", { toolUseResult: { isAsync: true, status: "async_launched", agentId: "reviewer" } }, false),
    done("a2", "Started a reviewer.", false),
  ];
  const inherited = [prompt("p1", "review it"), use("p2", "call-read", "Read", { file_path: "/w/a.ts" }), result("p3", "call-read", "contents")];
  const reviewer = [
    ...inherited,
    use("p4", "call-fork", "Agent", { description: "check styles", prompt: "you check styles", subagent_type: "fork" }),
    result("p6", "call-fork", "styles are fine"),
    done("p7", "Review done."),
  ];
  const fork = [
    ...inherited,
    use("f1", "call-fork", "Agent", { description: "check styles", prompt: "you check styles", subagent_type: "fork" }),
    result("f2", "call-fork", "Fork started — that fork is you."),
    use("f3", "call-grep", "Grep", { pattern: "color" }),
    result("f4", "call-grep", "2 matches"),
    done("f5", "styles are fine"),
  ];
  main.push(notification("n1", "call-reviewer", "completed", "Review done.", false));
  return session(main, {
    reviewer: { meta: { agentType: "general-purpose", toolUseId: "call-reviewer" }, lines: reviewer },
    fork: { meta: { agentType: "fork", isFork: true, toolUseId: "call-fork", parentAgentId: "reviewer" }, lines: fork },
  });
}

describe("Claude sub-agent statuses on re-import", () => {
  it("reads a fork's copy of its parent's conversation as the parent's, not as the fork's own calls", () => {
    const { all, underway } = attach(forkingSession());
    // The read happened once, in the reviewer; the fork's copy doesn't repeat it under the fork.
    expect(parentsOf(all, "call-read")).toEqual(new Set(["call-reviewer"]));
    // The fork's launch is the reviewer's call; its copy in the fork never nests it under itself.
    expect(parentsOf(all, "call-fork")).toEqual(new Set(["call-reviewer"]));
    expect(parentsOf(all, "call-grep")).toEqual(new Set(["call-fork"]));
    for (const id of ["call-reviewer", "call-read", "call-fork", "call-grep"]) expect([id, finalStatus(all, id)]).toEqual([id, "completed"]);
    expect(tools(underway)).toEqual([]);
  });

  it("reads a fork the same way when a whole transcript is read at once (history re-read)", () => {
    const { updates } = readTranscript(forkingSession());
    expect(parentsOf(updates, "call-read")).toEqual(new Set(["call-reviewer"]));
    expect(parentsOf(updates, "call-fork")).toEqual(new Set(["call-reviewer"]));
    expect(parentsOf(updates, "call-grep")).toEqual(new Set(["call-fork"]));
  });

  it("follows a sub-agent's own background agent from its launch to its notification", () => {
    const launchText = "Async agent launched successfully.\nagentId: inner (internal ID)\nThe agent is working in the background.";
    const reviewer = (finished: boolean) => [
      prompt("p1", "review it"),
      use("p2", "call-inner", "Agent", { description: "scan", prompt: "scan", subagent_type: "Explore", run_in_background: true }),
      // A sub-agent's file has no structured launch result: the request and Claude's text say it.
      result("p3", "call-inner", launchText),
      done("p4", "Waiting for the scan."),
      ...(finished ? [notification("p5", "call-inner", "completed", "Nothing found.")] : []),
    ];
    const main = [
      prompt("u1", "review it", false),
      use("a1", "call-reviewer", "Agent", { description: "review", prompt: "review it", subagent_type: "general-purpose" }, false),
    ];
    // Still scanning: the inner agent's call stays open, under way.
    const running = attach(session(main, { reviewer: { meta: { toolUseId: "call-reviewer" }, lines: reviewer(false) } }));
    expect(finalStatus(running.all, "call-inner")).toBe("in_progress");
    expect(lastTurn(running.all, "call-inner")).toBe("started");
    // Reported back: completed with its report, its turn over.
    const finished = attach(session(main, { reviewer: { meta: { toolUseId: "call-reviewer" }, lines: reviewer(true) } }));
    expect(finalStatus(finished.all, "call-inner")).toBe("completed");
    expect(lastTurn(finished.all, "call-inner")).toBe("ended");
    expect(tools(finished.all).find((update) => update.toolCallId === "call-inner" && update.status === "completed")?.content)
      .toEqual([{ type: "content", content: { type: "text", text: "Nothing found." } }]);
    expect(parentsOf(finished.all, "call-inner")).toEqual(new Set(["call-reviewer"]));
  });

  it("orders child files by time, so an inner agent's start doesn't land after its end", () => {
    const main = [
      prompt("u1", "review it", false),
      use("a1", "call-reviewer", "Agent", { description: "review", prompt: "review it", subagent_type: "general-purpose" }, false),
    ];
    const reviewerHead = [
      prompt("p1", "review it"),
      use("p2", "call-inner", "Agent", { description: "scan", prompt: "scan", subagent_type: "Explore", run_in_background: true }),
      result("p3", "call-inner", "Async agent launched successfully.\nagentId: inner"),
    ];
    // Written while the reviewer waits, so between its launch and its notification.
    const inner = [prompt("i1", "scan"), done("i2", "Nothing found.")];
    const reviewer = [...reviewerHead, notification("p5", "call-inner", "completed", "Nothing found."), done("p6", "Review done.")];
    // "agent-a…" is read before "agent-b…": the reviewer's later notification comes first in reading order.
    const { all } = attach(session(main, {
      "a-reviewer": { meta: { toolUseId: "call-reviewer" }, lines: reviewer },
      "b-inner": { meta: { toolUseId: "call-inner" }, lines: inner },
    }));
    expect(lastTurn(all, "call-inner")).toBe("ended");
  });
});

describe("Settling calls a log left open", () => {
  const item = (itemId: string, updates: SessionUpdate[], ts?: number) => ({ itemId, updates, ts });
  const call = (toolCallId: string, status: "in_progress" | "completed" | "failed", parentToolCallId?: string): SessionUpdate =>
    ({ sessionUpdate: "tool_call_update", toolCallId, status, ...(parentToolCallId ? { parentToolCallId } : {}) });

  it("closes what the history ends, with the call's parent from the history, and leaves the rest", () => {
    const history = [
      item("tool:a", [{ sessionUpdate: "tool_call", toolCallId: "a", title: "Read", status: "in_progress", parentToolCallId: "p" }, call("a", "completed", "p")], 10),
      item("tool:b", [call("b", "failed")], 20),
      // A teammate's call: ended, then reopened by its next turn. Still open.
      item("tool:c", [call("c", "completed")], 30),
      item("tool:c+1", [call("c", "in_progress")], 40),
    ];
    expect(settledCalls(history, ["a", "b", "c", "never-in-history"])).toEqual([
      { update: call("a", "completed", "p"), ts: 10 },
      { update: call("b", "failed"), ts: 20 },
    ]);
    expect(settledCalls(history, [])).toEqual([]);
    expect(settledCalls(history, undefined)).toEqual([]);
  });

  it("closes the fork-era stale calls of a re-imported session and nothing still running", () => {
    const path = forkingSession();
    const { history } = attach(path);
    // As an older host left it: the read and the fork's launch re-opened by the fork's copy.
    const settled = settledCalls(history, ["call-read", "call-fork"]).map((entry) => entry.update);
    expect(settled).toEqual([call("call-read", "completed", "call-reviewer"), call("call-fork", "completed", "call-reviewer")]);
  });
});

describe("A Claude turn's mode", () => {
  it("says plan when the prompt was sent in plan mode, and nothing for an ordinary turn", async () => {
    const { transcriptLine } = await import("../src/drivers/claude/transcript.js");
    const start = (mode?: string) => transcriptLine(JSON.stringify({ type: "user", uuid: `u-${mode}`, isSidechain: false, timestamp: at(), ...(mode ? { permissionMode: mode } : {}), message: { role: "user", content: "plan the change" } }))
      .updates.find((update) => update.sessionUpdate === "ls_turn");
    expect(start("plan")).toEqual({ sessionUpdate: "ls_turn", state: "started", mode: "plan" });
    expect(start("acceptEdits")).toEqual({ sessionUpdate: "ls_turn", state: "started" });
    expect(start()).toEqual({ sessionUpdate: "ls_turn", state: "started" });
  });
});

describe("A foreground sub-agent's turn", () => {
  it("ends when its call returns, even when its own transcript ends on handing back its report", async () => {
    const { settledSubturns } = await import("../src/drivers/settle.js");
    const head = [
      prompt("u1", "review the viewer", false),
      use("a1", "call-review", "Agent", { description: "review viewer", prompt: "review", subagent_type: "general-purpose" }, false),
    ];
    // Written while the call waits, before it returns.
    const child = [
      prompt("c1", "review"),
      use("c2", "call-handback", "SubagentHandback", { message: "all good" }),
      result("c3", "call-handback", "Report delivered to your caller."),
    ];
    const main = [...head, result("r1", "call-review", "[Subagent hand-back] all good", {}, false), done("a2", "Reviewed.", false)];
    const { all, history } = attach(session(main, { reviewer: { meta: { toolUseId: "call-review" }, lines: child } }));
    expect(finalStatus(all, "call-review")).toBe("completed");
    expect(lastTurn(all, "call-review")).toBe("ended");
    expect(settledSubturns(history).map((entry) => entry.update)).toEqual([{ sessionUpdate: "ls_turn", state: "ended", parentToolCallId: "call-review", stopReason: "end_turn" }]);
  });
});

describe("A Claude spawn card's last word", () => {
  const lastDetail = (updates: SessionUpdate[], id: string) => tools(updates).filter((update) => update.toolCallId === id && update.detail).at(-1)?.detail;

  it("carries the agent's final state with the detail it was started with, foreground and background", async () => {
    const { settledSpawnCards } = await import("../src/drivers/settle.js");
    const head = [
      prompt("u1", "two reviews", false),
      use("a1", "call-front", "Agent", { description: "front review", prompt: "review", subagent_type: "Explore" }, false),
    ];
    const main = [
      ...head,
      result("r1", "call-front", "fine", {}, false),
      use("a2", "call-back", "Agent", { description: "back review", prompt: "review", subagent_type: "general-purpose", run_in_background: true }, false),
      result("r2", "call-back", "Async agent launched successfully.", { toolUseResult: { isAsync: true, status: "async_launched", agentId: "back" } }, false),
      use("a3", "call-killed", "Agent", { description: "slow review", prompt: "review", subagent_type: "general-purpose", run_in_background: true }, false),
      result("r3", "call-killed", "Async agent launched successfully.", { toolUseResult: { isAsync: true, status: "async_launched", agentId: "slow" } }, false),
      done("a4", "Both started.", false),
      notification("n1", "call-back", "completed", "all good", false),
      notification("n2", "call-killed", "killed", "", false),
    ];
    const { all, history } = attach(session(main, {}));
    expect(lastDetail(all, "call-front")).toEqual({ type: "subagent", action: "spawn", task: "front review", agentType: "Explore", state: "completed" });
    expect(lastDetail(all, "call-back")).toMatchObject({ task: "back review", agentType: "general-purpose", state: "completed" });
    expect(lastDetail(all, "call-killed")).toMatchObject({ task: "slow review", state: "stopped" });
    expect(settledSpawnCards(history).map((entry) => [(entry.update as Tool).toolCallId, ((entry.update as Tool).detail as { state?: string }).state]))
      .toEqual([["call-front", "completed"], ["call-back", "completed"], ["call-killed", "stopped"]]);
  });

  it("is left without a final state while a background agent works on", () => {
    const main = [
      prompt("u1", "review", false),
      use("a1", "call-back", "Agent", { description: "back review", prompt: "review", subagent_type: "general-purpose", run_in_background: true }, false),
      result("r1", "call-back", "Async agent launched successfully.", { toolUseResult: { isAsync: true, status: "async_launched", agentId: "back" } }, false),
    ];
    const { all } = attach(session(main, {}));
    expect((lastDetail(all, "call-back") as { state?: string }).state).toBeUndefined();
    expect(finalStatus(all, "call-back")).toBe("in_progress");
  });
});
