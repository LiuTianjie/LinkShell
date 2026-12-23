import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsageStatistics } from "../src/usage.js";

// Compressed fixtures need zstd, in node:zlib from Node 22.15: on an older Node these cases are
// skipped (what the scan reports there is in codex-rollout-no-zstd.test.ts).
const zstdCompress = (zlib as unknown as { zstdCompressSync?: (data: Buffer) => Buffer }).zstdCompressSync;

const temporary: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const first = "01a125ca-04f5-70f0-9a01-c45fa2bfebbc";
const second = "01a1255f-1c58-7ce1-ad61-72d2ae1c131e";
/** (One time for every line: a copy of a rollout carries the times of the original.) */
const at = new Date().toISOString();
const fileName = (id: string) => `rollout-2026-12-01T10-00-00-${id}.jsonl`;
/** A rollout as Codex writes one: who it is, the model, then cumulative token counts between long tool output. */
function rollout(id: string, counts: [input: number, output: number, cached: number][]) {
  const noise = JSON.stringify({ timestamp: at, type: "response_item", payload: { type: "function_call_output", output: "输出 token_count ".repeat(20_000) } });
  return [
    JSON.stringify({ timestamp: at, type: "session_meta", payload: { id } }),
    JSON.stringify({ timestamp: at, type: "turn_context", payload: { model: "gpt-test" } }),
    ...counts.flatMap(([input, output, cached]) => [
      noise,
      JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached } } } }),
    ]),
  ].join("\n") + "\n";
}
async function homes() {
  const root = await mkdtemp(join(tmpdir(), "linkshell-usage-zst-"));
  temporary.push(root);
  const codex = join(root, "codex"), day = join(codex, "sessions", "2026", "12", "01"), archived = join(codex, "archived_sessions");
  await mkdir(day, { recursive: true });
  await mkdir(archived, { recursive: true });
  return { roots: { codex, claude: join(root, "claude") }, day, archived };
}
const compressed = (content: string) => zstdCompress!(Buffer.from(content));
/** The scan is not repeated within a minute. */
function aMinuteLater() {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
}

describe.skipIf(typeof zstdCompress !== "function")("Codex usage across rollout compression", () => {
  it("counts a compressed rollout as the file it replaced, and what was counted does not fall when Codex compresses it", async () => {
    const { roots, day } = await homes();
    const old = rollout(first, [[1000, 200, 400], [2500, 450, 900], [4000, 700, 1500]]);
    await writeFile(join(day, fileName(first)), old);
    await writeFile(join(day, fileName(second)), rollout(second, [[300, 50, 0]]));
    const service = new UsageStatistics(roots);
    const before = await service.summary({ days: 7, agent: "codex" });
    expect(before.totals).toMatchObject({ records: 4, sessions: 2, inputTokens: 2800, outputTokens: 750, cacheReadTokens: 1500 });

    // A week on, Codex replaces the first with its compressed form.
    await rm(join(day, fileName(first)));
    await writeFile(join(day, `${fileName(first)}.zst`), compressed(old));
    aMinuteLater();
    const after = await service.summary({ days: 7, agent: "codex" });
    expect(after.totals).toEqual(before.totals);
    expect(after.models).toEqual(before.models);
    expect(after.warnings).toEqual([]);

    // The same for a host that starts once everything is compressed.
    expect((await new UsageStatistics(roots).summary({ days: 7, agent: "codex" })).totals).toEqual(before.totals);
  });

  it("counts a session once when both forms of its rollout, or an archived copy, are there", async () => {
    const { roots, day, archived } = await homes();
    // Being compressed while Codex writes on: the file as written is ahead of the compressed one.
    await writeFile(join(day, `${fileName(first)}.zst`), compressed(rollout(first, [[1000, 200, 0]])));
    await writeFile(join(day, fileName(first)), rollout(first, [[1000, 200, 0], [1600, 300, 0]]));
    await writeFile(join(archived, `${fileName(first)}.zst`), compressed(rollout(first, [[1000, 200, 0]])));
    const report = await new UsageStatistics(roots).summary({ days: 7, agent: "codex" });
    expect(report.totals).toMatchObject({ records: 2, sessions: 1, inputTokens: 1600, outputTokens: 300 });
    expect(report.warnings).toEqual([]);
  });

  it("says so when a compressed rollout can't be read, and counts the rest", async () => {
    const { roots, day } = await homes();
    await writeFile(join(day, `${fileName(first)}.zst`), "not zstd at all");
    await writeFile(join(day, fileName(second)), rollout(second, [[300, 50, 0]]));
    const report = await new UsageStatistics(roots).summary({ days: 7, agent: "codex" });
    expect(report.totals).toMatchObject({ records: 1, inputTokens: 300 });
    expect(report.warnings).toEqual([expect.stringContaining("1 个日志文件")]);
  });
});
