import * as childProcess from "node:child_process";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const { sessionHolders } = await import("../src/drivers/claude/holders.js");

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe.skipIf(process.platform === "win32")("asking when a holder's process started", () => {
  it("asks once while the holder is seen on every watch tick, and again after a gap", () => {
    const pid = Number(execSync("sleep 60 >/dev/null 2>&1 & echo $!", { shell: "/bin/sh" }).toString().trim());
    cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
    const procStart = execSync(`ps -o lstart= -p ${pid}`, { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).toString().trim();
    const configDir = mkdtempSync(join(tmpdir(), "lsh-claude-asked-"));
    cleanups.push(() => rmSync(configDir, { recursive: true, force: true }));
    mkdirSync(join(configDir, "sessions"));
    const sessionId = randomUUID();
    writeFileSync(join(configDir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, status: "busy", procStart, pidDomain: process.platform }));
    const ps = vi.mocked(childProcess.spawnSync);
    const asks = () => ps.mock.calls.filter(([command]) => command === "/bin/ps").length;
    vi.useFakeTimers({ toFake: ["Date"] });
    const before = asks();
    for (let tick = 0; tick < 20; tick++) {
      expect(sessionHolders(configDir, sessionId)).toHaveLength(1);
      vi.setSystemTime(Date.now() + 3000);
    }
    expect(asks() - before).toBe(1);
    vi.setSystemTime(Date.now() + 10_000);
    expect(sessionHolders(configDir, sessionId)).toHaveLength(1);
    expect(asks() - before).toBe(2);
  });
});
