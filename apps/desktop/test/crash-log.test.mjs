import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_CRASH_LOG_FILENAME,
  recordChildProcessCrash,
  recordRendererCrash,
  redactCrashText,
} from "../dist/main/crash-log.js";

test("records redacted renderer and child process crash JSONL with 0600 permissions", () => {
  const home = mkdtempSync(join(tmpdir(), "linkshell-crash-log-"));
  try {
    const fixedTime = () => new Date("2026-12-04T12:00:00.000Z");
    const fixedMemory = () => ({ rss: 120_000, heapTotal: 60_000, heapUsed: 40_000, external: 5_000, arrayBuffers: 0 });
    const hexSecret = "a".repeat(64);
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature123456";

    const renderer = recordRendererCrash(
      home,
      {
        reason: `oom at ${home}/state.db Bearer supersecret123 desktop=cap_1234567890abcdef ${jwt} ${hexSecret} alice@example.com`,
        exitCode: 137,
      },
      { version: "0.10.136", platform: "darwin", arch: "arm64", now: fixedTime, memoryUsage: fixedMemory },
    );
    assert.ok(renderer);
    assert.equal(renderer.kind, "renderer");
    assert.equal(renderer.exitCode, 137);
    assert.equal(renderer.version, "0.10.136");
    assert.deepEqual(renderer.memory, { rss: 120_000, heapTotal: 60_000, heapUsed: 40_000, external: 5_000 });

    const child = recordChildProcessCrash(
      home,
      {
        type: "GPU",
        reason: "crashed ticket=ticket_1234567890abcdef sk-secretapikey1234567890",
        exitCode: 11,
        serviceName: "gpu.mojom.GpuService",
      },
      { version: "0.10.136", platform: "darwin", arch: "arm64", now: fixedTime, memoryUsage: fixedMemory },
    );
    assert.ok(child);
    assert.equal(child.kind, "child-process");
    assert.equal(child.processType, "GPU");

    const logPath = join(home, DESKTOP_CRASH_LOG_FILENAME);
    assert.ok(existsSync(logPath));
    if (process.platform !== "win32") {
      assert.equal(statSync(logPath).mode & 0o777, 0o600);
    }

    const raw = readFileSync(logPath, "utf8");
    assert.ok(!raw.includes("supersecret123"));
    assert.ok(!raw.includes("cap_1234567890abcdef"));
    assert.ok(!raw.includes("ticket_1234567890abcdef"));
    assert.ok(!raw.includes("sk-secretapikey1234567890"));
    assert.ok(!raw.includes(hexSecret));
    assert.ok(!raw.includes(jwt));
    assert.ok(!raw.includes("alice@example.com"));
    assert.ok(!raw.includes(home));

    const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].kind, "renderer");
    assert.equal(lines[1].kind, "child-process");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("auto-rotates desktop-crash.log at maxBytes keeping at most 2 archives", () => {
  const home = mkdtempSync(join(tmpdir(), "linkshell-crash-rotate-"));
  try {
    const logPath = join(home, DESKTOP_CRASH_LOG_FILENAME);
    for (let i = 0; i < 6; i++) {
      recordRendererCrash(
        home,
        { reason: `crash-${i}-${"x".repeat(80)}`, exitCode: i },
        { version: "1.0.0", maxBytes: 200, maxArchives: 2 },
      );
    }
    assert.ok(existsSync(logPath));
    assert.ok(existsSync(`${logPath}.1`));
    assert.ok(existsSync(`${logPath}.2`));
    assert.ok(!existsSync(`${logPath}.3`));
    if (process.platform !== "win32") {
      assert.equal(statSync(`${logPath}.1`).mode & 0o777, 0o600);
      assert.equal(statSync(`${logPath}.2`).mode & 0o777, 0o600);
    }
    assert.equal(redactCrashText("clean-reason"), "clean-reason");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
