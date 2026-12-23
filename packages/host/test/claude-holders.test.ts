import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { holdersActivity, holdsSession, parseLstart, sessionHolders } from "../src/drivers/claude/holders.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A process that is not a Claude: what the system may give a dead Claude's pid to. */
function sleeper(): number {
  const pid = Number(execSync("sleep 60 >/dev/null 2>&1 & echo $!", { shell: "/bin/sh" }).toString().trim());
  cleanups.push(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  });
  return pid;
}

/** A process's start as Claude records it: `ps -o lstart=` in UTC and the C locale. */
function startOf(pid: number): string {
  return execSync(`ps -o lstart= -p ${pid}`, { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).toString().trim();
}

function registry() {
  const configDir = mkdtempSync(join(tmpdir(), "lsh-claude-holders-"));
  cleanups.push(() => rmSync(configDir, { recursive: true, force: true }));
  mkdirSync(join(configDir, "sessions"), { recursive: true });
  const record = (pid: number, entry: Record<string, unknown>) =>
    writeFileSync(join(configDir, "sessions", `${pid}.json`), JSON.stringify({ pid, kind: "interactive", entrypoint: "cli", ...entry }));
  return { configDir, record };
}

describe("what Claude's holder records say", () => {
  it("reads a process's start as ps prints it, in UTC", () => {
    expect(parseLstart("Wed Dec 23 02:41:26 2026")).toBe(Date.UTC(2026, 11, 23, 2, 41, 26));
    expect(parseLstart("Thu Dec  3 02:41:26 2026")).toBe(Date.UTC(2026, 11, 3, 2, 41, 26));
    expect(parseLstart("1798000555193")).toBeUndefined();
    expect(parseLstart("三 12月/23 02:41:26 2026")).toBeUndefined();
  });

  it("takes the most demanding word of a session's holders, and an unknown word as busy", () => {
    expect(holdersActivity([{ pid: 1, status: "idle" }, { pid: 2, status: "waiting" }, { pid: 3, status: "busy" }])).toBe("waiting");
    expect(holdersActivity([{ pid: 1, status: "idle" }, { pid: 2, status: "busy" }])).toBe("busy");
    expect(holdersActivity([{ pid: 1, status: "idle" }, { pid: 2 }])).toBe("unsaid");
    expect(holdersActivity([{ pid: 1, status: "idle" }])).toBe("idle");
    expect(holdersActivity([{ pid: 1, status: "pondering" }, { pid: 2, status: "idle" }])).toBe("busy");
    expect(holdersActivity([])).toBe("unsaid");
  });
});

describe.skipIf(process.platform === "win32")("which process holds a Claude session", () => {
  it("counts a record only while its pid is still the process that wrote it", () => {
    const { configDir, record } = registry();
    const sessionId = randomUUID();
    const pid = sleeper();
    // The Claude that wrote this is gone and the system gave its pid to something else: the start times differ.
    record(pid, { sessionId, status: "busy", procStart: "Mon Jan  1 00:00:00 2024", pidDomain: process.platform });
    expect(sessionHolders(configDir, sessionId)).toEqual([]);
    // The same pid, started when the record says: that Claude.
    const procStart = startOf(pid);
    record(pid, { sessionId, status: "busy", procStart, pidDomain: process.platform });
    expect(sessionHolders(configDir, sessionId)).toMatchObject([{ pid, status: "busy", procStart }]);
    // An older Claude records no start: the pid existing is all there is to go by.
    record(pid, { sessionId });
    expect(sessionHolders(configDir, sessionId)).toMatchObject([{ pid }]);
    // A start in a form this driver doesn't read is not proof of anything.
    record(pid, { sessionId, procStart: "12345678" });
    expect(sessionHolders(configDir, sessionId)).toMatchObject([{ pid }]);
    process.kill(pid, "SIGKILL");
    const deadline = Date.now() + 3000;
    while (sessionHolders(configDir, sessionId).length > 0 && Date.now() < deadline) execSync("sleep 0.05");
    expect(sessionHolders(configDir, sessionId)).toEqual([]);
  });

  it("asks again before a signal: the record, the session it names and the process's start", () => {
    const { configDir, record } = registry();
    const sessionId = randomUUID();
    const pid = sleeper();
    const procStart = startOf(pid);
    record(pid, { sessionId, status: "busy", procStart, pidDomain: process.platform });
    const [holder] = sessionHolders(configDir, sessionId);
    expect(holder).toBeDefined();
    expect(holdsSession(configDir, sessionId, holder!)).toBe(true);
    // That Claude went on to another session (/clear): its pid is no longer this session's.
    record(pid, { sessionId: randomUUID(), status: "busy", procStart, pidDomain: process.platform });
    expect(holdsSession(configDir, sessionId, holder!)).toBe(false);
    // The record was replaced by another process's with the same pid.
    record(pid, { sessionId, status: "busy", procStart: "Mon Jan  1 00:00:00 2024", pidDomain: process.platform });
    expect(holdsSession(configDir, sessionId, holder!)).toBe(false);
    // The record is gone.
    rmSync(join(configDir, "sessions", `${pid}.json`));
    expect(holdsSession(configDir, sessionId, holder!)).toBe(false);
  });

  it("keeps a holder in another pid numbering as a holder, and never as one to signal", () => {
    const { configDir, record } = registry();
    const sessionId = randomUUID();
    const pid = sleeper();
    // A Claude in a container: the pid is the container's, and here it names an unrelated process.
    record(pid, { sessionId, status: "busy", procStart: "Mon Jan  1 00:00:00 2024", pidDomain: "elsewhere" });
    const [holder] = sessionHolders(configDir, sessionId);
    expect(holder).toMatchObject({ pid, status: "busy", pidDomain: "elsewhere" });
    expect(holdsSession(configDir, sessionId, holder!)).toBe(false);
  });
});
