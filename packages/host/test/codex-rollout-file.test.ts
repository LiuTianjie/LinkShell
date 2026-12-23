import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@linkshell/wire";
import { archivedThreadIds } from "../src/drivers/codex/archives.js";
import { rolloutAttention } from "../src/drivers/codex/attention.js";
import { CodexDriver, lastTurnContext } from "../src/drivers/codex/driver.js";
import type { CodexThread } from "../src/drivers/codex/mapper.js";
import { RolloutUnreadable, resolveRollout, rolloutLines, rolloutStamp } from "../src/drivers/codex/rollout-file.js";
import { SessionHub } from "../src/hub.js";
import { HostStore } from "../src/store.js";

// Codex's compressed rollouts are zstd; node:zlib has it from Node 22.15. On an older Node these
// fixtures can't be made, so the cases that need one are skipped (what the host does there is in
// codex-rollout-no-zstd.test.ts).
const zstdCompress = (zlib as unknown as { zstdCompressSync?: (data: Buffer) => Buffer }).zstdCompressSync;
const withZstd = describe.skipIf(typeof zstdCompress !== "function");

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const id = "01a125ca-04f5-70f0-9a01-c45fa2bfebbc";
const name = `rollout-2026-12-01T10-00-00-${id}.jsonl`;
/** A Codex home, and where the app-server says the thread's rollout is. */
function home() {
  const dir = mkdtempSync(join(tmpdir(), "ls-codex-rollout-"));
  dirs.push(dir);
  const day = join(dir, "sessions", "2026", "12", "01");
  mkdirSync(day, { recursive: true });
  mkdirSync(join(dir, "archived_sessions"));
  return { dir, reported: join(day, name), archived: join(dir, "archived_sessions", name) };
}
const body = (lines: string[]) => lines.join("\n") + "\n";
/** As Codex does it: the compressed file replaces the one it was made from. */
function compress(path: string, content: string) {
  rmSync(path, { force: true });
  writeFileSync(`${path}.zst`, zstdCompress!(Buffer.from(content)));
}
async function linesOf(file: { path: string; compressed: boolean }, maxBytes?: number) {
  const lines: string[] = [];
  for await (const line of rolloutLines(file, maxBytes)) lines.push(line);
  return lines;
}
async function waitFor(probe: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", type, payload });
const started = line("event_msg", { type: "task_started", turn_id: "t" });
const ended = line("event_msg", { type: "task_complete", turn_id: "t" });
const questions = [{ title: "先做哪一个？", options: ["甲", "乙"] }];
const ask = line("response_item", { type: "function_call", name: "request_user_input_async", call_id: "call-q", arguments: JSON.stringify({ questions }) });
const question = { id: JSON.stringify(["request_user_input_async", "call-q", 0]), ...questions[0]! };
const context = line("turn_context", { model: "gpt-from-rollout", effort: "high", approval_policy: "never", sandbox_policy: { type: "danger-full-access" } });
const filler = Array.from({ length: 300 }, (_, index) => line("response_item", { type: "message", role: "assistant", content: [{ text: "输出".repeat(100), index }] }));

describe("finding a thread's rollout", () => {
  it("finds the file under the path Codex reports, wherever it has gone since, and nothing where there is none", () => {
    const { dir, reported, archived } = home();
    expect(resolveRollout(reported)).toBeUndefined();
    writeFileSync(reported, "{}\n");
    expect(resolveRollout(reported)).toMatchObject({ path: reported, compressed: false });
    // Compressed in place: the app-server goes on reporting the `.jsonl`.
    renameSync(reported, `${reported}.zst`);
    const compressed = resolveRollout(reported);
    expect(compressed).toMatchObject({ path: `${reported}.zst`, compressed: true });
    // Both for a moment: the one as written is the one Codex writes.
    writeFileSync(reported, "{}\n{}\n");
    const plain = resolveRollout(reported);
    expect(plain).toMatchObject({ path: reported, compressed: false });
    expect(rolloutStamp(plain!)).not.toBe(rolloutStamp(compressed!));
    expect(resolveRollout(`${reported}.zst`)).toMatchObject({ path: reported });
    // Archived since the path was reported, compressed or not.
    rmSync(`${reported}.zst`);
    renameSync(reported, archived);
    expect(resolveRollout(reported)).toMatchObject({ path: archived, compressed: false });
    renameSync(archived, `${archived}.zst`);
    expect(resolveRollout(reported)).toMatchObject({ path: `${archived}.zst`, compressed: true });
    // Restored since it was reported as archived.
    renameSync(`${archived}.zst`, `${reported}.zst`);
    expect(resolveRollout(archived)).toMatchObject({ path: `${reported}.zst`, compressed: true });
    expect(resolveRollout(join(dir, "elsewhere", name))).toBeUndefined();
  });

  it("lists an archived thread once while both forms of its rollout are there", async () => {
    const { dir, archived } = home();
    writeFileSync(archived, "");
    writeFileSync(`${archived}.zst`, "");
    expect(await archivedThreadIds(dir)).toEqual([id]);
  });
});

withZstd("reading a compressed rollout", () => {
  it("gives the same lines as the file it was compressed from, without holding it whole", async () => {
    const { reported } = home();
    // A line far longer than a read chunk, characters that straddle chunks, and no newline at the end.
    const content = [started, line("response_item", { text: "长输出".repeat(700_000) }), ...filler, ended].join("\n");
    writeFileSync(reported, content);
    const plain = await linesOf(resolveRollout(reported)!);
    expect(plain).toEqual(content.split("\n"));
    compress(reported, content);
    const file = resolveRollout(reported)!;
    expect(file.compressed).toBe(true);
    expect(await linesOf(file)).toEqual(plain);
    await expect(linesOf(file, 1024 * 1024)).rejects.toBeInstanceOf(RolloutUnreadable);
  });

  it("reads the current turn and its unanswered questions from the end of it", async () => {
    const { reported } = home();
    compress(reported, body([started, ended, ...filler, started, ask, ...filler]));
    // (Small chunks: the turn's start is many reads back from the end.)
    expect(await rolloutAttention(reported, 4096)).toEqual({ running: true, questions: [question] });
    compress(reported, body([started, ask, ...filler, ended]));
    expect(await rolloutAttention(reported)).toEqual({ running: false, questions: [] });
    // No turn boundary within the part looked at: nothing known, not "idle".
    compress(reported, body([started, ask, ...filler]));
    expect(await rolloutAttention(reported, 1024, 4096)).toBeUndefined();
  });

  it("reads the last turn's settings from it", async () => {
    const { reported } = home();
    compress(reported, body([line("turn_context", { model: "old" }), ...filler, context, ...filler]));
    expect(await lastTurnContext(reported, 1000)).toMatchObject({ model: "gpt-from-rollout", effort: "high" });
  });
});

/** A driver whose app-server is `rpc`, with a real hub to say what reaches a device. */
function driverWith(dir: string, rpc: (method: string, params: Record<string, unknown>) => unknown, options: { observeIntervalMs?: number } = {}) {
  const driver = new CodexDriver({ socketPath: join(dir, "codex.sock"), hostVersion: "test", env: { CODEX_HOME: dir }, sharedSocketPath: false, ...options });
  const store = new HostStore(join(dir, "state.db"));
  const hub = new SessionHub(store, [driver]);
  Object.assign(driver, { host: hub.driverHost });
  vi.spyOn(driver, "status").mockReturnValue({ installed: true });
  const calls: string[] = [];
  vi.spyOn(driver as unknown as { rpc: (method: string, params: unknown) => Promise<unknown> }, "rpc").mockImplementation(async (method, params) => {
    calls.push(method);
    return rpc(method, params as Record<string, unknown>);
  });
  const stop = async () => { await hub.stop(); store.close(); };
  return { driver, hub, calls, stop };
}
const models = { data: [{ id: "gpt-from-rollout", model: "gpt-from-rollout", displayName: "From rollout", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: null };
const turns = { data: [{ id: "turn", status: "completed", completedAt: 2, itemsView: "full", items: [{ id: "reply", type: "agentMessage", text: "done" }] }], nextCursor: null };
const configOf = (events: SessionEvent[]) => events.flatMap((event) => (event.update.sessionUpdate === "ls_config" ? [Object.fromEntries(event.update.options.map((option) => [option.id, option.current]))] : [])).at(-1);

withZstd("the driver's direct reads, on a thread whose rollout Codex has compressed", () => {
  it("settles in the session list what it saw under way before the file was compressed", async () => {
    const { dir, reported } = home();
    writeFileSync(reported, body([started, ask]));
    const thread: CodexThread = { id, cwd: "/w", path: reported, createdAt: 1, updatedAt: 2, status: { type: "notLoaded" } };
    const { driver, stop } = driverWith(dir, () => ({ data: [thread] }));
    try {
      expect((await driver.listSessions(50))[0]).toMatchObject({ state: "running", asyncQuestions: [question] });
      compress(reported, body([started, ask, ended]));
      expect((await driver.listSessions(50))[0]).toMatchObject({ state: "idle", asyncQuestions: [] });
    } finally {
      await stop();
    }
  });

  it("takes the model of a joined thread from it when the app-server names none", async () => {
    const { dir, reported } = home();
    compress(reported, body([context, ...filler]));
    const thread = { id, cwd: dir, path: reported, createdAt: 1, updatedAt: 2, status: { type: "idle" }, turns: [] };
    const { driver, hub, stop } = driverWith(dir, (method) => {
      if (method === "thread/turns/list") return turns;
      if (method === "model/list") return models;
      throw new Error(`not offered: ${method}`);
    });
    vi.spyOn(driver as unknown as { resume: () => Promise<unknown> }, "resume").mockResolvedValue({ resumed: { thread }, home: "own", excludedTurns: true });
    hub.driverHost.sessionSeen("codex", { nativeId: id, cwd: dir, createdAt: 1000, updatedAt: 2000, state: "idle" });
    const events: SessionEvent[] = [];
    try {
      await hub.subscribe(`codex:${id}`, 0, { event: (event) => events.push(event) });
      await waitFor(() => configOf(events) !== undefined);
      expect(configOf(events)).toMatchObject({ model: "gpt-from-rollout" });
    } finally {
      await stop();
    }
  });

  it("shows the settings of a thread another Codex holds, and reads the thread again only when its file changes", async () => {
    const { dir, reported } = home();
    compress(reported, body([context, ...filler]));
    const thread = { id, cwd: dir, path: reported, createdAt: 1, updatedAt: 2, status: { type: "notLoaded" }, historyMode: "paginated", turns: [] };
    const { driver, hub, calls, stop } = driverWith(dir, (method) => {
      if (method === "thread/read") return { thread };
      if (method === "thread/turns/list") return turns;
      if (method === "model/list") return models;
      throw new Error(`not offered: ${method}`);
    }, { observeIntervalMs: 15 });
    vi.spyOn(driver as unknown as { resume: () => Promise<unknown> }, "resume").mockRejectedValue(new Error(`thread ${id} already has an active writer`));
    hub.driverHost.sessionSeen("codex", { nativeId: id, cwd: dir, createdAt: 1000, updatedAt: 2000, state: "idle" });
    const events: SessionEvent[] = [];
    const reads = () => calls.filter((method) => method === "thread/read").length;
    try {
      await hub.subscribe(`codex:${id}`, 0, { event: (event) => events.push(event) });
      await waitFor(() => configOf(events)?.effort === "high");
      expect(configOf(events)).toMatchObject({ model: "gpt-from-rollout", effort: "high", permissions: "full-access" });
      // Opening it, and the first look after: from then on the unchanged file says there is nothing new.
      await waitFor(() => reads() === 2);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(reads()).toBe(2);
      // The other Codex wrote: the file is as written again, and the thread is read once more.
      rmSync(`${reported}.zst`);
      writeFileSync(reported, body([context, ...filler, started]));
      await waitFor(() => reads() === 3);
      expect(dirname(resolveRollout(reported)!.path)).toBe(dirname(reported));
    } finally {
      await stop();
    }
  });
});
