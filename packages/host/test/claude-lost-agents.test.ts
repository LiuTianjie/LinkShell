import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionUpdate } from "@linkshell/wire";
import { ClaudeDriver } from "../src/drivers/claude/driver.js";
import { encodeProjectDir } from "../src/drivers/claude/transcript.js";
import type { DriverHost } from "../src/drivers/types.js";

// A Claude session re-imported when no Claude holds it any more: its background agents went with
// the process that ran them, and a log an older host left open is closed where the transcript ends it.

const dirs: string[] = [];
const drivers: ClaudeDriver[] = [];
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.stop();
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const cwd = "/w/project";
const id = "5b22776b-0000-4000-8000-000000000001";
const line = (entry: Record<string, unknown>) => JSON.stringify({ isSidechain: false, sessionId: id, cwd, entrypoint: "cli", timestamp: "2026-12-22T03:00:00.000Z", ...entry });
const main = [
  line({ type: "user", uuid: "u1", message: { role: "user", content: "audit the images" } }),
  line({ type: "assistant", uuid: "a1", message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-read", name: "Read", input: { file_path: "/w/project/a.png" } }] } }),
  line({ type: "user", uuid: "r1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-read", content: "an image" }] } }),
  line({ type: "assistant", uuid: "a2", message: { id: "m2", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-agent", name: "Agent", input: { description: "Audit image sizes", prompt: "audit", subagent_type: "general-purpose", run_in_background: true } }] } }),
  line({ type: "user", uuid: "r2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-agent", content: [{ type: "text", text: "Async agent launched successfully." }] }] },
    toolUseResult: { isAsync: true, status: "async_launched", agentId: "aimages" } }),
  line({ type: "assistant", uuid: "a3", message: { id: "m3", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "The audit runs in the background." }] } }),
];

function setup(agentWrittenAgoMs: number) {
  const config = mkdtempSync(join(tmpdir(), "lsh-claude-lost-"));
  dirs.push(config);
  // Claude keeps holder records here; none names this session: no Claude has it open.
  mkdirSync(join(config, "sessions"));
  const project = join(config, "projects", encodeProjectDir(cwd));
  const sub = join(project, id, "subagents");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(project, `${id}.jsonl`), main.map((entry) => `${entry}\n`).join(""));
  writeFileSync(join(sub, "agent-aimages.meta.json"), JSON.stringify({ agentType: "general-purpose", toolUseId: "call-agent" }));
  const child = join(sub, "agent-aimages.jsonl");
  writeFileSync(child, `${JSON.stringify({ type: "user", isSidechain: true, uuid: "c1", timestamp: "2026-12-22T03:00:01.000Z", message: { role: "user", content: "audit" } })}\n`);
  const written = (Date.now() - agentWrittenAgoMs) / 1000;
  utimesSync(child, written, written);
  return config;
}

function makeHost(open: string[] = []) {
  const updates: SessionUpdate[] = [];
  const state = new Map<string, string>();
  const host: DriverHost = {
    update: (_agent, _nativeId, update) => { updates.push(update); },
    sessionSeen: () => {},
    follow: async () => {},
    detached: () => {},
    queue: () => {},
    removed: () => {},
    tasks: () => [],
    desktop: () => undefined,
    state: () => ({ get: (key) => state.get(key), set: (key, value) => { state.set(key, value); } }),
    openToolCalls: () => open,
    log: () => {},
  };
  return { host, updates };
}

async function attach(config: string, host: DriverHost) {
  const driver = new ClaudeDriver({ env: { ...process.env, CLAUDE_CONFIG_DIR: config }, hostVersion: "test", adapter: { command: process.execPath, args: [] } });
  drivers.push(driver);
  (driver as unknown as { host: DriverHost }).host = host;
  await driver.attach(id, { cwd });
  await driver.stop();
}

const about = (updates: SessionUpdate[], call: string) => updates.flatMap((update) => {
  const u = update as { sessionUpdate: string; toolCallId?: string; parentToolCallId?: string; status?: string; state?: string; stopReason?: string };
  if (u.toolCallId !== call && u.parentToolCallId !== call) return [];
  return [[u.sessionUpdate, u.status ?? u.state, u.stopReason].filter(Boolean).join(" ")];
});

describe("A Claude session no Claude holds any more", () => {
  it("ends a background agent that went with its process, once, and keeps it ended on the next import", async () => {
    const config = setup(10 * 60_000);
    const { host, updates } = makeHost();
    await attach(config, host);
    expect(about(updates, "call-agent")).toEqual(["tool_call in_progress", "ls_turn started", "tool_call_update failed", "ls_turn ended unknown"]);
    // The card keeps what it was started with and says the outcome is unknown.
    expect(updates.find((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "call-agent" && update.status === "failed"))
      .toMatchObject({ detail: { type: "subagent", action: "spawn", task: "Audit image sizes", agentType: "general-purpose", state: "unknown" } });
    updates.length = 0;
    await attach(config, host);
    expect(about(updates, "call-agent")).toEqual([]);
  });

  it("leaves a background agent whose transcript was just written running", async () => {
    const config = setup(5_000);
    const { host, updates } = makeHost();
    await attach(config, host);
    expect(about(updates, "call-agent")).not.toContain("tool_call_update failed");
    expect(about(updates, "call-agent")[0]).toBe("tool_call in_progress");
  });

  it("closes a call the log still has open when the transcript ends it, and nothing else", async () => {
    const config = setup(5_000);
    const { host, updates } = makeHost(["call-read", "call-agent"]);
    await attach(config, host);
    const closing = updates.filter((update) => update.sessionUpdate === "tool_call_update" && !("content" in update && update.content));
    expect(closing).toEqual([{ sessionUpdate: "tool_call_update", toolCallId: "call-read", status: "completed" }]);
  });
});

/** A foreground reviewer (finished) that started a background scan of its own. */
function nestedSetup(scanWrittenAgoMs: number) {
  const config = mkdtempSync(join(tmpdir(), "lsh-claude-lost-nested-"));
  dirs.push(config);
  mkdirSync(join(config, "sessions"));
  const project = join(config, "projects", encodeProjectDir(cwd));
  const sub = join(project, id, "subagents");
  mkdirSync(sub, { recursive: true });
  const side = (entry: Record<string, unknown>) => JSON.stringify({ isSidechain: true, sessionId: id, cwd, timestamp: "2026-12-22T03:00:01.000Z", ...entry });
  writeFileSync(join(project, `${id}.jsonl`), [
    line({ type: "user", uuid: "u1", message: { role: "user", content: "review it" } }),
    line({ type: "assistant", uuid: "a1", message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-reviewer", name: "Agent", input: { description: "Review", prompt: "review", subagent_type: "general-purpose" } }] } }),
    line({ type: "user", uuid: "r1", timestamp: "2026-12-22T03:00:05.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-reviewer", content: "reviewed; a scan runs on" }] } }),
    line({ type: "assistant", uuid: "a2", timestamp: "2026-12-22T03:00:06.000Z", message: { id: "m2", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }),
  ].map((entry) => `${entry}\n`).join(""));
  writeFileSync(join(sub, "agent-reviewer.meta.json"), JSON.stringify({ agentType: "general-purpose", toolUseId: "call-reviewer" }));
  const reviewer = join(sub, "agent-reviewer.jsonl");
  writeFileSync(reviewer, [
    side({ type: "user", uuid: "c1", message: { role: "user", content: "review" } }),
    side({ type: "assistant", uuid: "c2", message: { id: "n1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-scan", name: "Agent", input: { description: "Scan", prompt: "scan", subagent_type: "Explore", run_in_background: true } }] } }),
    side({ type: "user", uuid: "c3", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-scan", content: [{ type: "text", text: "Async agent launched successfully.\nagentId: scan" }] }] } }),
  ].map((entry) => `${entry}\n`).join(""));
  writeFileSync(join(sub, "agent-scan.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "call-scan" }));
  const scan = join(sub, "agent-scan.jsonl");
  writeFileSync(scan, `${side({ type: "user", uuid: "s1", message: { role: "user", content: "scan" } })}\n`);
  const old = (Date.now() - 10 * 60_000) / 1000;
  utimesSync(reviewer, old, old);
  const written = (Date.now() - scanWrittenAgoMs) / 1000;
  utimesSync(scan, written, written);
  return config;
}

describe("A background agent a sub-agent started, when no Claude holds the session", () => {
  it("is ended once, under its sub-agent, with its card's detail and an unknown outcome, and stays ended", async () => {
    const config = nestedSetup(10 * 60_000);
    const { host, updates } = makeHost();
    await attach(config, host);
    const lost = updates.filter((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "call-scan" && update.status === "failed");
    expect(lost).toEqual([{ sessionUpdate: "tool_call_update", toolCallId: "call-scan", status: "failed", parentToolCallId: "call-reviewer",
      detail: { type: "subagent", action: "spawn", task: "Scan", agentType: "Explore", state: "unknown" } }]);
    expect(updates.filter((update) => update.sessionUpdate === "ls_turn" && update.parentToolCallId === "call-scan").at(-1)).toMatchObject({ state: "ended", stopReason: "unknown" });
    updates.length = 0;
    await attach(config, host);
    expect(updates.filter((update) => "toolCallId" in update && update.toolCallId === "call-scan" && update.sessionUpdate === "tool_call_update" && update.status === "failed")).toEqual([]);
    expect(updates.some((update) => update.sessionUpdate === "ls_turn" && update.parentToolCallId === "call-scan" && update.state === "started")).toBe(false);
  });

  it("stays running while its transcript was just written", async () => {
    const config = nestedSetup(5_000);
    const { host, updates } = makeHost();
    await attach(config, host);
    expect(updates.some((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "call-scan" && update.status === "failed")).toBe(false);
  });
});
