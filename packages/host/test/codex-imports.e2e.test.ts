import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectHost } from "../src/rpc/client.js";
import { startHost, type RunningHost } from "../src/host.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { CodexImports, hasOwnTurns, IMPORTS_LEDGER } from "../src/drivers/codex/imports.js";
import { resolveRollout } from "../src/drivers/codex/rollout-file.js";

const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));

const COPY = "01a2d647-acdc-7cd0-84bf-8aa8e800c78c";
const CONTINUED = "01a2d647-accf-7e22-89b8-7272da757b2b";
const OPENED = "01a2d647-acdd-7e83-98f5-4156039723ee";

/** A rollout as Codex writes a Claude Code session it copied in: every turn is an import turn. */
function importedRollout(id: string, firstMessage: string): string {
  const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: "2027-01-02T12:02:31.274Z", type, payload });
  return [
    line("session_meta", { id, cwd: "/seed/copies", originator: "Codex Desktop", source: "vscode" }),
    line("event_msg", { type: "task_started", turn_id: "external-import-turn-1" }),
    line("event_msg", { type: "user_message", message: firstMessage }),
    line("event_msg", { type: "agent_message", message: "copied answer" }),
    line("event_msg", { type: "task_complete", turn_id: "external-import-turn-1" }),
    line("event_msg", { type: "agent_message", message: "<EXTERNAL SESSION IMPORTED>" }),
  ].join("\n") + "\n";
}

const ownTurn = [
  JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "019b-own-turn" } }),
  JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "019b-own-turn" } }),
].join("\n") + "\n";

let root: string;
let codexHome: string;
let home: string;
let host: RunningHost;
const rolloutOf = (id: string) => join(codexHome, "sessions", "2027", "01", "02", `rollout-2027-01-02T20-02-31-${id}.jsonl`);
const listed = () => host.hub.listSessions({ limit: 1000 }).sessions.filter((session) => session.agent === "codex");
const ledger = (records: { id: string; title: string }[]) =>
  writeFileSync(join(codexHome, IMPORTS_LEDGER), JSON.stringify({
    records: records.map(({ id, title }) => ({
      source_path: `/Users/me/.claude/projects/-seed-copies/${id}.jsonl`,
      imported_thread_id: id,
      imported_at: 1798891351,
      title,
    })),
    detected_connector_records: [],
  }));

let seeds: { id: string; name: string; preview: string; path: string }[];
const start = () => startHost({
  home,
  version: "test",
  drivers: (paths) => [
    new CodexDriver({
      socketPath: paths.codexSocket,
      command: FAKE_CODEX,
      env: { ...process.env, CODEX_HOME: codexHome, FAKE_CODEX_SEED: "1", FAKE_CODEX_SEED_THREADS_AT: JSON.stringify(seeds) },
      hostVersion: "test",
      sharedSocketPath: false,
    }),
  ],
  discoveryIntervalMs: 0,
  log: () => {},
});

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "lsh-codex-imports-"));
  codexHome = join(root, "codex");
  home = join(root, "linkshell");
  mkdirSync(join(codexHome, "sessions", "2027", "01", "02"), { recursive: true });
  writeFileSync(rolloutOf(COPY), importedRollout(COPY, "这个会话专门用来记录问题"));
  writeFileSync(rolloutOf(CONTINUED), importedRollout(CONTINUED, "为什么 state.db 会膨胀") + ownTurn);
  writeFileSync(rolloutOf(OPENED), importedRollout(OPENED, "你帮我看一看我跟 antigravity 最近的会话"));
  chmodSync(FAKE_CODEX, 0o755);
  seeds = [
    { id: COPY, name: "图片反馈问题记录", preview: "这个会话专门用来记录问题", path: rolloutOf(COPY) },
    { id: CONTINUED, name: "state.db 膨胀与存储内容", preview: "为什么 state.db 会膨胀", path: rolloutOf(CONTINUED) },
    { id: OPENED, name: "Antigravity 会话问题排查", preview: "你帮我看一看我跟 antigravity 最近的会话", path: rolloutOf(OPENED) },
  ];
  host = await start();
});

afterAll(async () => {
  await host?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("Codex's copies of other agents' sessions", () => {
  it("were listed as Codex sessions while Codex's import ledger didn't name them, and one was opened in LinkShell", async () => {
    // What an earlier host stored: the copies as sessions of their own, beside the Claude originals.
    expect(listed().map((session) => session.nativeId).sort()).toEqual([COPY, CONTINUED, OPENED, expect.any(String)].sort());
    const phone = await connectHost(host.paths.hostSocket);
    try {
      const opened = listed().find((session) => session.nativeId === OPENED)!;
      await phone.call("sessions.subscribe", { sessionId: opened.id, fromSeq: 0 });
      expect(host.hub.listSessions({ limit: 1000 }).sessions.find((session) => session.id === opened.id)?.lastSeq).toBeGreaterThan(0);
      expect(listed().find((session) => session.nativeId === COPY)?.lastSeq).toBe(0);
    } finally {
      phone.close();
    }
  });

  it("are hidden after a restart once the ledger names them, unless opened in LinkShell or continued in Codex", async () => {
    await host.stop();
    ledger([{ id: COPY, title: "图片反馈问题记录" }, { id: CONTINUED, title: "state.db 膨胀与存储内容" }, { id: OPENED, title: "Antigravity 会话问题排查" }]);
    host = await start();
    const ids = listed().map((session) => session.nativeId);
    // Untouched: a second entry for the Claude session, and nothing of it is in LinkShell.
    expect(ids).not.toContain(COPY);
    // Opened in LinkShell before: the user chose it there, so it stays.
    expect(ids).toContain(OPENED);
    // Continued in Codex: a Codex conversation now, so it stays.
    expect(ids).toContain(CONTINUED);
    // A thread Codex didn't copy is untouched.
    expect(listed().some((session) => session.title === "Seeded thread")).toBe(true);
    // Hiding writes a status line to the copy's log; that is not the user opening it, so it stays hidden.
    await host.hub.refreshDiscovery();
    expect(listed().map((session) => session.nativeId)).not.toContain(COPY);
  });

  it("come back once someone goes on with them in Codex", async () => {
    appendFileSync(rolloutOf(COPY), ownTurn);
    await host.hub.refreshDiscovery();
    expect(listed().map((session) => session.nativeId)).toContain(COPY);
  });
});

describe("CodexDriver.nativeSessionAvailability for copied threads", () => {
  it("hides only a copy whose rollout was read as untouched: one outside the listed page or with an unreadable rollout stays", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-codex-availability-"));
    try {
      const sessions = join(dir, "sessions", "2027", "01", "02");
      mkdirSync(sessions, { recursive: true });
      const rollout = (id: string, content: string) => {
        const path = join(sessions, `rollout-2027-01-02T20-02-31-${id}.jsonl`);
        writeFileSync(path, content);
        return path;
      };
      writeFileSync(join(dir, IMPORTS_LEDGER), JSON.stringify({
        records: [COPY, CONTINUED, OPENED].map((id) => ({ imported_thread_id: id, imported_at: 1798891351, source_path: `/x/${id}.jsonl` })),
      }));
      const driver = new CodexDriver({ socketPath: join(dir, "codex.sock"), env: { CODEX_HOME: dir }, hostVersion: "test", sharedSocketPath: false });
      const listedPage = [
        { id: COPY, path: rollout(COPY, importedRollout(COPY, "hi")) },
        // Its rollout has no turn this host can read.
        { id: CONTINUED, path: rollout(CONTINUED, "{}\n") },
      ];
      // OPENED is in the ledger but not on the page thread/list returned.
      await (driver as unknown as { readCopiedTurns(threads: unknown[]): Promise<void> }).readCopiedTurns(listedPage);
      expect(driver.nativeSessionAvailability(COPY)).toBe("missing");
      expect(driver.nativeSessionAvailability(CONTINUED)).toBe("unknown");
      expect(driver.nativeSessionAvailability(OPENED)).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CodexImports", () => {
  it("reads the ledger again when Codex rewrites it, and knows no copies without one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-codex-ledger-"));
    try {
      const imports = new CodexImports(() => dir);
      expect(imports.importOf(COPY)).toBeUndefined();
      writeFileSync(join(dir, IMPORTS_LEDGER), JSON.stringify({ records: [{ imported_thread_id: COPY, imported_at: 10, source_path: "/x.jsonl" }, { nope: 1 }, null] }));
      expect(imports.importOf(COPY)).toEqual({ importedAt: 10_000, sourcePath: "/x.jsonl" });
      writeFileSync(join(dir, IMPORTS_LEDGER), "{ being written");
      expect(imports.importOf(COPY)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tells a copied rollout from one with a turn of Codex's own, and says nothing of one without turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-codex-turns-"));
    try {
      const write = (name: string, content: string) => {
        writeFileSync(join(dir, name), content);
        return resolveRollout(join(dir, name))!;
      };
      expect(await hasOwnTurns(write("rollout-2027-01-02T20-02-31-a.jsonl", importedRollout("a", "hi")))).toBe(false);
      expect(await hasOwnTurns(write("rollout-2027-01-02T20-02-31-b.jsonl", importedRollout("b", "hi") + ownTurn))).toBe(true);
      expect(await hasOwnTurns(write("rollout-2027-01-02T20-02-31-c.jsonl", "{}\n"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
