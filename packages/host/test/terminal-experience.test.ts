import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostStore } from "../src/store.js";
import { preloadTerminalState } from "../src/terminal-state.js";
import { TerminalManager } from "../src/terminals.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) {
    await step();
  }
});

async function until(check: () => boolean, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("Host PTY cold-start, 1-RTT brand-new attach & high-output flow control", () => {
  it("creates terminals without synchronous snapshot serialization overhead and supports 1-RTT contiguous attach from (seq=0, frame=1)", async () => {
    preloadTerminalState();
    const home = mkdtempSync(join(tmpdir(), "lsh-term-fast-"));
    const store = new HostStore(join(home, "state.db"));
    const env = { PATH: process.env.PATH, HOME: home, SHELL: "/bin/sh", ENV: "", PS1: "$ " };
    const manager = new TerminalManager(env, store);
    cleanup.push(async () => {
      manager.stop();
      store.close();
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    const info = manager.create({ cwd: home, cols: 132, rows: 42 });
    expect(info.cols).toBe(132);
    expect(info.rows).toBe(42);
    // Metadata row is immediately visible in SQLite without forcing an empty snapshot serialize on create()
    expect(store.listTerminals().map((t) => t.id)).toContain(info.id);

    // Brand-new attach with fromSeq=0, fromFrame=1 hits the contiguous non-reset fast path (no 2nd terminals.state RTT!)
    const chunks: string[] = [];
    const attached = manager.attach(
      info.id,
      (_seq, data) => chunks.push(data),
      0,
      "frames-v1",
      1,
      true,
    );
    expect(attached.reset).toBe(false);
    expect(attached.state).toBeUndefined();
    expect(attached.recording?.afterFrame).toBe(1);

    manager.input(info.id, "printf 'fast-ready-%d\\n' 99\n");
    await until(() => chunks.join("").includes("fast-ready-99"));
  });

  it("applies PTY high/low watermark flow control during massive output bursts and preserves lossless mirror snapshots", async () => {
    const home = mkdtempSync(join(tmpdir(), "lsh-term-flow-"));
    const store = new HostStore(join(home, "state.db"));
    const env = { PATH: process.env.PATH, HOME: home, SHELL: "/bin/sh", ENV: "", PS1: "$ " };
    const manager = new TerminalManager(env, store);
    cleanup.push(async () => {
      manager.stop();
      store.close();
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    const info = manager.create({ cwd: home, cols: 100, rows: 30 });
    let received = "";
    manager.attach(info.id, (_seq, data) => {
      received += data;
    });

    // Emit >3.2 MB of rapid output (>3x the 1 MB PTY_HIGH_WATER_BYTES) ending with a unique sentinel
    const script =
      "const line = 'FLOW_LINE_' + 'x'.repeat(110) + '\\n'; for (let i = 0; i < 28000; i++) process.stdout.write(line); process.stdout.write('FLOW_DONE_SENTINEL_42\\n');";
    const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
    manager.input(info.id, `${quote(process.execPath)} -e ${quote(script)}\n`);

    await until(() => received.includes("FLOW_DONE_SENTINEL_42"), 15000);

    // Fresh snapshot attach after the burst must cleanly contain the final sentinel without corruption
    const snapAttach = manager.attach(info.id, () => undefined);
    expect(snapAttach.reset).toBe(true);
    expect(snapAttach.replay).toContain("FLOW_DONE_SENTINEL_42");
  }, 20000);
});
