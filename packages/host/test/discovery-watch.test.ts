import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DiscoveryWatcher } from "../src/discovery-watch.js";
import { installRecheckDue } from "../src/drivers/binary-fingerprint.js";
import { codexListingFile } from "../src/drivers/codex/driver.js";

type Listener = (event: string, file: string | null) => void;

function fakeWatch() {
  const listeners = new Map<string, Listener>();
  const watchers: (EventEmitter & { closed: boolean })[] = [];
  const watch = ((dir: string, _options: unknown, listener: Listener) => {
    listeners.set(dir, listener);
    const watcher = Object.assign(new EventEmitter(), { closed: false, close() { watcher.closed = true; } });
    watchers.push(watcher);
    return watcher;
  }) as unknown as typeof import("node:fs").watch;
  return { watch, watchers, change: (dir: string, file: string) => listeners.get(dir)?.("change", file) };
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "lsh-dw-")); dirs.push(dir); return dir; };

describe("DiscoveryWatcher", () => {
  it("lists a watched agent once, then only after a relevant change or while a session is in a turn", () => {
    const dir = tempDir();
    const fake = fakeWatch();
    const watcher = new DiscoveryWatcher(fake.watch, true);
    const specs = [{ dir, relevant: (file: string) => !file.endsWith("-shm") }];
    expect(watcher.due("a", specs)).toBe(true);
    watcher.started("a");
    watcher.finished("a", false);
    expect(watcher.due("a", specs)).toBe(false);
    fake.change(dir, "state.db-shm");
    expect(watcher.due("a", specs)).toBe(false);
    fake.change(dir, "sessions/x.jsonl");
    expect(watcher.due("a", specs)).toBe(true);
    watcher.started("a");
    watcher.finished("a", true);
    // A turn can end by time alone: listed on every tick until it is seen to end.
    expect(watcher.due("a", specs)).toBe(true);
    watcher.started("a");
    watcher.finished("a", false);
    expect(watcher.due("a", specs)).toBe(false);
    // A failed listing is tried again.
    fake.change(dir, "x");
    watcher.started("a");
    watcher.finished("a", undefined);
    expect(watcher.due("a", specs)).toBe(true);
    watcher.close();
    expect(fake.watchers.every((entry) => entry.closed)).toBe(true);
  });

  it("falls back to listing every tick without a watch, a folder or a working watcher", () => {
    const dir = tempDir();
    const fake = fakeWatch();
    const watcher = new DiscoveryWatcher(fake.watch, true);
    expect(watcher.due("none", undefined)).toBe(true);
    expect(watcher.due("missing", [{ dir: join(dir, "not-yet") }])).toBe(true);
    expect(watcher.due("missing", [{ dir: join(dir, "not-yet") }])).toBe(true);
    expect(new DiscoveryWatcher(fake.watch, false).due("off", [{ dir }])).toBe(true);
    const specs = [{ dir }];
    watcher.due("a", specs);
    watcher.started("a");
    watcher.finished("a", false);
    expect(watcher.due("a", specs)).toBe(false);
    fake.watchers.at(-1)!.emit("error", new Error("EMFILE"));
    // Made again, and the new watch starts out due.
    expect(watcher.due("a", specs)).toBe(true);
    watcher.close();
  });
});

describe("installRecheckDue", () => {
  it("runs the version command again only for a changed signature or a binary that gave no version", () => {
    expect(installRecheckDue(undefined, undefined, false)).toBe(false);
    expect(installRecheckDue("agy=missing", "agy=missing", false)).toBe(false);
    expect(installRecheckDue("agy=/bin/agy|x", "agy=missing", false)).toBe(true);
    expect(installRecheckDue("claude=/bin/claude|1", "claude=/bin/claude|1", true)).toBe(false);
    expect(installRecheckDue("claude=/bin/claude|1", "claude=/bin/claude|1", false)).toBe(true);
    expect(installRecheckDue("a=missing\nb=/bin/b|1", "a=missing\nb=/bin/b|1", false)).toBe(true);
  });
});

describe("codexListingFile", () => {
  it("ignores Codex's logs, locks, temporary files and readers' -shm files", () => {
    for (const file of ["sessions/2027/01/02/rollout-1.jsonl", "archived_sessions/r.jsonl", "state_5.sqlite", "state_5.sqlite-wal", "session_index.jsonl", "external_agent_session_imports.json", "sqlite/codex.db-wal"]) {
      expect(codexListingFile(file), file).toBe(true);
    }
    for (const file of ["tmp/arg0-macos/x/apply_patch", "logs_2.sqlite-wal", "log/codex-tui.log", "session_index.jsonl.lock", "state_5.sqlite-shm", "shell_snapshots/a.sh", ".tmp1rdPat"]) {
      expect(codexListingFile(file), file).toBe(false);
    }
  });
});
