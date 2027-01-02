import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acpAgentSettingsSchema, type SessionDriver, type SessionUpdate } from "@linkshell/wire";
import { AcpDriver } from "../src/drivers/acp/driver.js";
import { ClaudeDriver } from "../src/drivers/claude/driver.js";
import type { DriverHost } from "../src/drivers/types.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fakeHost() {
  const updates: { nativeId: string; update: SessionUpdate }[] = [];
  const state = new Map<string, Map<string, string>>();
  const drivers = new Map<string, SessionDriver>();
  const bucket = (key: string) => {
    let entries = state.get(key);
    if (!entries) state.set(key, (entries = new Map()));
    return { get: (k: string) => entries!.get(k), set: (k: string, v: string) => void entries!.set(k, v) };
  };
  const host: DriverHost = {
    agentSettings: () => acpAgentSettingsSchema.parse({ protocolVersion: 1, experimental: true }),
    sessionSeen: () => {},
    update: (_agent, nativeId, update) => {
      updates.push({ nativeId, update });
      // The hub keeps the last reported driver on the session's summary.
      if (update.sessionUpdate === "ls_driver") drivers.set(nativeId, update.driver);
    },
    follow: async () => {},
    detached: () => {},
    queue: () => {},
    removed: () => {},
    tasks: () => [],
    desktop: () => undefined,
    sessionDriver: (_agent, nativeId) => drivers.get(nativeId),
    state: (agent, nativeId) => bucket(`${agent}:${nativeId}`),
    agentState: (agent) => bucket(agent),
    log: () => {},
  };
  return { host, updates };
}

interface Internal {
  host: DriverHost;
  connection: { protocolVersion: 1; alive: boolean; notify: () => void; stop: () => Promise<void> };
  stateFor: (id: string, cwd: string) => { loaded: boolean };
  onUpdate: (sessionId: string, raw: unknown) => void;
}

function wire<T extends AcpDriver>(driver: T, host: DriverHost): Internal {
  const internal = driver as unknown as Internal;
  internal.host = host;
  internal.connection = { protocolVersion: 1, alive: true, notify: () => {}, stop: async () => {} };
  internal.stateFor("root", "/repo").loaded = true;
  return internal;
}

const claudeMeta = (parent: string) => ({ _meta: { claudeCode: { parentToolUseId: parent } } });
const prompt = "Review commit 42d3e5c8 in /repo. Read AGENTS.md first.";

/** What Claude Code's ACP adapter sends for one background Agent call (ids from a real session). */
function backgroundAgent(internal: Internal) {
  internal.onUpdate("root", { sessionUpdate: "subagent_update", sessionId: "ac8130", title: "Review detached-bridge commit", description: "general-purpose", capabilities: { cancel: {} }, state: { state: "running" } });
  // The parent's record of the task it sent, and the child's own copy of it.
  internal.onUpdate("root", { sessionUpdate: "session_message", messageId: "toolu_01AD", senderSessionId: "root", recipientSessionId: "ac8130", content: [{ type: "text", text: prompt }] });
  internal.onUpdate("ac8130", { sessionUpdate: "session_message", messageId: "toolu_01AD", senderSessionId: "root", recipientSessionId: "ac8130", content: [{ type: "text", text: prompt }] });
  // What the Agent call returned at once.
  internal.onUpdate("root", { sessionUpdate: "session_message", messageId: "toolu_01AD:reply", senderSessionId: "ac8130", recipientSessionId: "root", content: [{ type: "text", text: "Async agent launched successfully. (This tool result is internal metadata — never quote it.)\nagentId: ac8130" }] });
  // The child's work names the parent's Agent call as its parent.
  internal.onUpdate("ac8130", { sessionUpdate: "tool_call", toolCallId: "toolu_016i", title: "git show --stat 42d3e5c8", kind: "execute", status: "pending", ...claudeMeta("toolu_01AD") });
  internal.onUpdate("ac8130", { sessionUpdate: "agent_message_chunk", messageId: "msg_cb22", content: { type: "text", text: "Looking at the diff." }, ...claudeMeta("toolu_01AD") });
  // A tool of the child's own that runs an agent: its work stays under that tool.
  internal.onUpdate("ac8130", { sessionUpdate: "tool_call", toolCallId: "toolu_nested", title: "Agent: dig deeper", kind: "other", status: "in_progress", ...claudeMeta("toolu_01AD") });
  internal.onUpdate("ac8130", { sessionUpdate: "tool_call", toolCallId: "toolu_deep", title: "Read file", kind: "read", status: "pending", ...claudeMeta("toolu_nested") });
}

describe("ACP child sessions (Claude background agents)", () => {
  it("nests the child's work, and the task it was given, under the child's own card", () => {
    const { host, updates } = fakeHost();
    const driver = new AcpDriver({ id: "sub-test", label: "Sub", tier: "remote", command: process.execPath, args: [], transport: "stdio" }, { hostVersion: "test" });
    backgroundAgent(wire(driver, host));
    const root = updates.filter((entry) => entry.nativeId === "root").map((entry) => entry.update as SessionUpdate & { parentToolCallId?: string; toolCallId?: string; messageId?: string });
    const card = "acp:subagent:ac8130";
    expect(root.find((update) => update.sessionUpdate === "tool_call" && update.toolCallId === card)).toMatchObject({ detail: { type: "subagent", action: "spawn", name: "Review detached-bridge commit" } });
    // Nothing between the sessions lands in the parent's own conversation.
    expect(root.filter((update) => update.sessionUpdate === "ls_message" && !update.parentToolCallId)).toEqual([]);
    // The parent's copy of the task and the child's are one message, in the card.
    const tasks = root.filter((update) => update.sessionUpdate === "ls_message" && update.parentToolCallId === card);
    expect(new Set(tasks.map((update) => update.messageId))).toEqual(new Set(["acp:ac8130:toolu_01AD", "acp:ac8130:toolu_01AD:reply"]));
    expect(root.find((update) => update.toolCallId === "acp:ac8130:toolu_016i")).toMatchObject({ parentToolCallId: card });
    expect(root.find((update) => update.sessionUpdate === "agent_message_chunk")).toMatchObject({ parentToolCallId: card });
    expect(root.find((update) => update.toolCallId === "acp:ac8130:toolu_nested")).toMatchObject({ parentToolCallId: card });
    expect(root.find((update) => update.toolCallId === "acp:ac8130:toolu_deep")).toMatchObject({ parentToolCallId: "acp:ac8130:toolu_nested" });
    // No card is named after the parent's call in the child's namespace.
    expect(root.some((update) => update.parentToolCallId === "acp:ac8130:toolu_01AD")).toBe(false);
  });

  it("drops Claude's launch acknowledgement and leaves out the transcript's copy of the same agent", async () => {
    const { host, updates } = fakeHost();
    const home = mkdtempSync(join(tmpdir(), "lsh-acp-child-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const driver = new ClaudeDriver({ env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") }, hostVersion: "test", adapter: { command: process.execPath, args: [] } });
    cleanups.push(() => driver.stop());
    backgroundAgent(wire(driver, host));
    const root = updates.filter((entry) => entry.nativeId === "root").map((entry) => entry.update as SessionUpdate & { parentToolCallId?: string; toolCallId?: string; messageId?: string });
    expect(root.some((update) => update.messageId?.endsWith(":reply"))).toBe(false);
    expect(root.find((update) => update.messageId === "acp:ac8130:toolu_01AD")).toMatchObject({ parentToolCallId: "acp:subagent:ac8130" });
    // The spawning call is remembered, across host restarts too.
    expect(JSON.parse(host.state("claude", "root").get("acpAgents") ?? "[]")).toEqual(["toolu_01AD"]);

    // Read back from the transcript (after the session went idle, or the host restarted), the same
    // agent arrives again as its Agent call with its work under it: that copy is left out.
    const before = updates.length;
    const emit = (update: SessionUpdate) => (driver as unknown as { emit: (id: string, update: SessionUpdate) => void }).emit("root", update);
    emit({ sessionUpdate: "tool_call", toolCallId: "toolu_01AD", title: "Agent: Review detached-bridge commit", kind: "other", status: "in_progress", detail: { type: "subagent", action: "spawn", task: "Review detached-bridge commit" } });
    emit({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: "toolu_01AD" });
    emit({ sessionUpdate: "tool_call", toolCallId: "toolu_016i", title: "Show commit file stats", kind: "execute", status: "in_progress", parentToolCallId: "toolu_01AD" });
    emit({ sessionUpdate: "tool_call", toolCallId: "toolu_x", title: "Read", kind: "read", status: "in_progress", parentToolCallId: "toolu_016i" });
    emit({ sessionUpdate: "tool_call_update", toolCallId: "toolu_01AD", status: "completed" });
    expect(updates.slice(before)).toEqual([]);
    // The rest of the conversation is untouched.
    emit({ sessionUpdate: "tool_call", toolCallId: "toolu_other", title: "Read", kind: "read", status: "in_progress" });
    expect(updates.slice(before).map((entry) => (entry.update as { toolCallId?: string }).toolCallId)).toEqual(["toolu_other"]);
  });
});

describe("ACP child sessions after a host restart", () => {
  it("keeps a child's work nested under its own calls from before the restart, and records only the parent's spawn call", async () => {
    const { host, updates } = fakeHost();
    const home = mkdtempSync(join(tmpdir(), "lsh-acp-child-restart-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const claude = () => new ClaudeDriver({ env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") }, hostVersion: "test", adapter: { command: process.execPath, args: [] } });
    const before = claude();
    cleanups.push(() => before.stop());
    backgroundAgent(wire(before, host));
    expect(JSON.parse(host.state("claude", "root").get("acpAgents") ?? "[]")).toEqual(["toolu_01AD"]);

    // The host restarts while the child is still working under its own Agent call (toolu_nested):
    // a new driver knows nothing of the child's calls, nor of the task message the parent sent.
    const after = claude();
    cleanups.push(() => after.stop());
    const internal = wire(after, host);
    updates.length = 0;
    internal.onUpdate("root", { sessionUpdate: "subagent_update", sessionId: "ac8130", title: "Review detached-bridge commit", capabilities: { cancel: {} }, state: { state: "running" } });
    internal.onUpdate("ac8130", { sessionUpdate: "tool_call", toolCallId: "toolu_deep2", title: "Read file", kind: "read", status: "pending", ...claudeMeta("toolu_nested") });
    internal.onUpdate("ac8130", { sessionUpdate: "agent_message_chunk", messageId: "msg_after", content: { type: "text", text: "Still digging." }, ...claudeMeta("toolu_nested") });
    // Work directly under the parent's Agent call, recorded before the restart, still goes on the child's card.
    internal.onUpdate("ac8130", { sessionUpdate: "tool_call", toolCallId: "toolu_top", title: "git log", kind: "execute", status: "pending", ...claudeMeta("toolu_01AD") });
    const root = updates.filter((entry) => entry.nativeId === "root").map((entry) => entry.update as SessionUpdate & { parentToolCallId?: string; toolCallId?: string });
    expect(root.find((update) => update.toolCallId === "acp:ac8130:toolu_deep2")).toMatchObject({ parentToolCallId: "acp:ac8130:toolu_nested" });
    expect(root.find((update) => update.sessionUpdate === "agent_message_chunk")).toMatchObject({ parentToolCallId: "acp:ac8130:toolu_nested" });
    expect(root.find((update) => update.toolCallId === "acp:ac8130:toolu_top")).toMatchObject({ parentToolCallId: "acp:subagent:ac8130" });
    expect(JSON.parse(host.state("claude", "root").get("acpAgents") ?? "[]")).toEqual(["toolu_01AD"]);
  });
});

describe("Claude: who drives the session", () => {
  const driverEvents = (updates: { update: SessionUpdate }[]) => updates.flatMap((entry) => (entry.update.sessionUpdate === "ls_driver" ? [entry.update.driver] : []));

  it("reports no release when only LinkShell's own Claude closes, and reports the terminal's handoffs", async () => {
    const { host, updates } = fakeHost();
    const home = mkdtempSync(join(tmpdir(), "lsh-claude-driver-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const driver = new ClaudeDriver({ env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") }, hostVersion: "test", adapter: { command: process.execPath, args: [] } });
    cleanups.push(() => driver.stop());
    const internal = driver as unknown as { host: DriverHost; setMode: (id: string, mode: "remote" | "desktop" | "idle", handedOver?: boolean) => void };
    internal.host = host;

    // Started and used from LinkShell: its Claude closes when the session goes idle, settings change or the host restarts.
    internal.setMode("s", "remote");
    internal.setMode("s", "idle");
    internal.setMode("s", "remote");
    internal.setMode("s", "idle");
    expect(driverEvents(updates)).toEqual(["remote"]);

    // The terminal takes it (`linkshell claude --resume`), then quits: that is a handoff both ways.
    internal.setMode("s", "desktop");
    internal.setMode("s", "idle");
    expect(driverEvents(updates)).toEqual(["remote", "desktop", "none"]);

    // Another Claude on the computer wrote to it while LinkShell had it: handed over.
    updates.length = 0;
    internal.setMode("t", "remote");
    internal.setMode("t", "idle", true);
    expect(driverEvents(updates)).toEqual(["remote", "none"]);
  });
});
