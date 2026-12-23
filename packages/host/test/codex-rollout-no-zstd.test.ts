import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A Node before 22.15 (the host supports 22.13): node:zlib there has no zstd decompression.
vi.mock("node:zlib", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return { ...real, createZstdDecompress: undefined, default: { ...(real.default as object), createZstdDecompress: undefined } };
});

import type { SessionEvent } from "@linkshell/wire";
import { rolloutAttention } from "../src/drivers/codex/attention.js";
import { CodexDriver, lastTurnContext } from "../src/drivers/codex/driver.js";
import type { CodexThread } from "../src/drivers/codex/mapper.js";
import { RolloutUnreadable, resolveRollout, rolloutLines, zstdAvailable } from "../src/drivers/codex/rollout-file.js";
import { SessionHub } from "../src/hub.js";
import { HostStore } from "../src/store.js";
import { UsageStatistics } from "../src/usage.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const id = "01a125ca-04f5-70f0-9a01-c45fa2bfebbc";
const other = "01a1255f-1c58-7ce1-ad61-72d2ae1c131e";
const fileName = (thread: string) => `rollout-2026-12-01T10-00-00-${thread}.jsonl`;
function home() {
  const dir = mkdtempSync(join(tmpdir(), "ls-codex-no-zstd-"));
  dirs.push(dir);
  const day = join(dir, "sessions", "2026", "12", "01");
  mkdirSync(day, { recursive: true });
  return { dir, day, reported: join(day, fileName(id)) };
}
/** What Codex leaves in place of a rollout it compressed. Its bytes don't matter here: nothing can read them. */
function compress(path: string) {
  rmSync(path, { force: true });
  writeFileSync(`${path}.zst`, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
}
async function waitFor(probe: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const at = new Date().toISOString();
const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: at, type, payload });
const started = line("event_msg", { type: "task_started", turn_id: "t" });
const questions = [{ title: "先做哪一个？", options: ["甲", "乙"] }];
const ask = line("response_item", { type: "function_call", name: "request_user_input_async", call_id: "call-q", arguments: JSON.stringify({ questions }) });
const question = { id: JSON.stringify(["request_user_input_async", "call-q", 0]), ...questions[0]! };
const context = line("turn_context", { model: "gpt-from-rollout", effort: "high", approval_policy: "never", sandbox_policy: { type: "danger-full-access" } });
const usage = (thread: string, input: number, output: number) => [
  line("session_meta", { id: thread }),
  line("turn_context", { model: "gpt-test" }),
  line("event_msg", { type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: 0 } } }),
].join("\n") + "\n";

describe("compressed rollouts on a Node without zstd", () => {
  it("are found but not read: every reader says it knows nothing", async () => {
    expect(zstdAvailable).toBe(false);
    const { reported } = home();
    compress(reported);
    const file = resolveRollout(reported);
    expect(file).toMatchObject({ compressed: true });
    expect(await rolloutAttention(reported)).toBeUndefined();
    expect(await lastTurnContext(reported)).toBeUndefined();
    await expect((async () => { for await (const _ of rolloutLines(file!)) void _; })()).rejects.toMatchObject({ reason: "no-zstd" });
    await expect((async () => { for await (const _ of rolloutLines(file!)) void _; })()).rejects.toBeInstanceOf(RolloutUnreadable);
  });

  it("usage says how many were left out, and does not take back what it counted before Codex compressed a file", async () => {
    const { dir, day } = home();
    writeFileSync(join(day, fileName(id)), usage(id, 1000, 200));
    writeFileSync(join(day, fileName(other)), usage(other, 300, 50));
    const service = new UsageStatistics({ codex: dir, claude: join(dir, "claude") });
    const before = await service.summary({ days: 7, agent: "codex" });
    expect(before.totals).toMatchObject({ records: 2, sessions: 2, inputTokens: 1300, outputTokens: 250 });
    expect(before.warnings).toEqual([]);

    compress(join(day, fileName(id)));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    const after = await service.summary({ days: 7, agent: "codex" });
    expect(after.totals).toEqual(before.totals);
    expect(after.warnings).toEqual([expect.stringMatching(/^1 个已压缩的 Codex 日志.*zstd/)]);

    // A host that starts afterwards has only the readable one, and says the count is short.
    const fresh = await new UsageStatistics({ codex: dir, claude: join(dir, "claude") }).summary({ days: 7, agent: "codex" });
    expect(fresh.totals).toMatchObject({ records: 1, inputTokens: 300 });
    expect(fresh.warnings).toEqual([expect.stringMatching(/^1 个已压缩的 Codex 日志/)]);
  });

  it("the session list keeps a pending question it can no longer check, instead of clearing it", async () => {
    const { dir, reported } = home();
    writeFileSync(reported, [started, ask, ""].join("\n"));
    const thread: CodexThread = { id, cwd: "/w", path: reported, createdAt: 1, updatedAt: 2, status: { type: "notLoaded" } };
    const driver = new CodexDriver({ socketPath: join(dir, "codex.sock"), hostVersion: "test", env: { CODEX_HOME: dir }, sharedSocketPath: false });
    vi.spyOn(driver as unknown as { rpc: () => Promise<unknown> }, "rpc").mockResolvedValue({ data: [thread] });
    try {
      expect((await driver.listSessions(50))[0]).toMatchObject({ state: "running", asyncQuestions: [question] });
      compress(reported);
      const listed = (await driver.listSessions(50))[0]!;
      // The state is the app-server's own; about questions nothing is said, so the host keeps what it has.
      expect(listed.state).toBe("idle");
      expect(listed).not.toHaveProperty("asyncQuestions");
    } finally {
      await driver.stop();
    }
  });

  it("a thread another Codex holds keeps the settings read before its rollout was compressed", async () => {
    const { dir, reported } = home();
    writeFileSync(reported, [context, started, ""].join("\n"));
    const thread = { id, cwd: dir, path: reported, model: "gpt-from-rollout", createdAt: 1, updatedAt: 2, status: { type: "notLoaded" }, historyMode: "paginated", turns: [] };
    const driver = new CodexDriver({ socketPath: join(dir, "codex.sock"), hostVersion: "test", env: { CODEX_HOME: dir }, sharedSocketPath: false, observeIntervalMs: 15 });
    const store = new HostStore(join(dir, "state.db"));
    const hub = new SessionHub(store, [driver]);
    Object.assign(driver, { host: hub.driverHost });
    vi.spyOn(driver, "status").mockReturnValue({ installed: true });
    let reads = 0;
    vi.spyOn(driver as unknown as { rpc: (method: string) => Promise<unknown> }, "rpc").mockImplementation(async (method) => {
      if (method === "thread/read") { reads++; return { thread }; }
      if (method === "thread/turns/list") return { data: [{ id: "turn", status: "completed", completedAt: 2, itemsView: "full", items: [{ id: "reply", type: "agentMessage", text: "done" }] }], nextCursor: null };
      if (method === "model/list") return { data: [{ id: "gpt-from-rollout", model: "gpt-from-rollout", displayName: "From rollout", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: null };
      throw new Error(`not offered: ${method}`);
    });
    vi.spyOn(driver as unknown as { resume: () => Promise<unknown> }, "resume").mockRejectedValue(new Error(`thread ${id} already has an active writer`));
    hub.driverHost.sessionSeen("codex", { nativeId: id, cwd: dir, createdAt: 1000, updatedAt: 2000, state: "idle" });
    const events: SessionEvent[] = [];
    const configs = () => events.flatMap((event) => (event.update.sessionUpdate === "ls_config" ? [Object.fromEntries(event.update.options.map((option) => [option.id, option.current]))] : []));
    try {
      await hub.subscribe(`codex:${id}`, 0, { event: (event) => events.push(event) });
      await waitFor(() => configs().at(-1)?.effort === "high");
      await waitFor(() => reads === 2);
      // Compressed: the thread is read again (its file changed), its settings can't be.
      compress(reported);
      await waitFor(() => reads === 3);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(reads).toBe(3);
      expect(configs().at(-1)).toMatchObject({ model: "gpt-from-rollout", effort: "high", permissions: "full-access" });
    } finally {
      await hub.stop();
      store.close();
    }
  });
});
