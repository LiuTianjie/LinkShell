import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionUpdate } from "@linkshell/wire";
import { applyEvents, emptyView, type TimelineItem } from "../../client-core/src/timeline.js";
import { exitCodeOf, toolDuration, toolOutcome, toolOutput } from "../../client-core/src/tool-labels.js";
import { BLOB_URI_PREFIX, BlobStore, INLINE_BLOB_THRESHOLD } from "../src/blob-store.js";
import { dropRedundantRawOutput, imageOf, slimEvent } from "../src/slim.js";
import { HostStore } from "../src/store.js";
import { planStartupVacuum, vacuumStateDbAtStartup } from "../src/store-vacuum.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ls-reclaim-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

/** A PNG-looking base64 payload of about `kb` KB, distinct per `seed`. */
function png(kb: number, seed = 1): string {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0, 0, 0, 1, 0]);
  return Buffer.concat([header, Buffer.alloc(kb * 768, seed)]).toString("base64");
}

function openStore(dir: string, options: { maxBlobBytes?: number } = {}): HostStore {
  return new HostStore(join(dir, "state.db"), {
    metadataBackupPath: false,
    terminalsDatabase: join(dir, "terminals.db"),
    ...options,
  });
}

function session(store: HostStore, id: string, updatedAt: number, state: "idle" | "running" = "idle"): void {
  store.upsertSession({ id, agent: "claude", nativeId: id, cwd: "/tmp", state, createdAt: updatedAt, updatedAt });
}

/** Writes a body the way hosts before image externalization did: straight into the row. */
function writeLegacy(dir: string, sessionId: string, seq: number, update: SessionUpdate): void {
  const db = new DatabaseSync(join(dir, "state.db"));
  const body = JSON.stringify(update);
  db.prepare("UPDATE events SET body = ? WHERE session_id = ? AND seq = ?").run(body, sessionId, seq);
  db.prepare("UPDATE event_meta SET bytes = ? WHERE session_id = ? AND seq = ?").run(Buffer.byteLength(body), sessionId, seq);
  db.close();
}

function rawBodies(dir: string, sessionId: string): { seq: number; body: string }[] {
  const db = new DatabaseSync(join(dir, "state.db"), { readOnly: true });
  const rows = db.prepare("SELECT seq, body FROM events WHERE session_id = ? ORDER BY seq").all(sessionId) as { seq: number; body: string }[];
  db.close();
  return rows;
}

/** What a client shows: the events it is sent, through client-core's timeline and the tool row's derived fields. */
function visible(store: HostStore, sessionId: string): string {
  const events = store.readEvents(sessionId, 0).map((event) => slimEvent(event, { lazyImages: true }));
  const norm = (items: TimelineItem[]): unknown[] =>
    items.map((item) =>
      item.kind === "tool"
        ? {
            ...item,
            rawOutput: undefined,
            sub: item.sub ? { ...item.sub, items: norm(item.sub.items) } : undefined,
            output: toolOutput(item),
            exit: exitCodeOf(item),
            outcome: toolOutcome(item),
            duration: toolDuration(item),
          }
        : item,
    );
  return JSON.stringify(norm(applyEvents(emptyView(sessionId), events).items));
}

const blobFiles = (dir: string) => (existsSync(join(dir, "blobs")) ? readdirSync(join(dir, "blobs")).filter((n) => /^[a-f0-9]{64}$/.test(n)) : []);

describe("image externalization on write", () => {
  it("moves Claude's Anthropic-shaped pictures and large data URLs in rawOutput to the blob store, once per picture", () => {
    const dir = tempDir();
    const store = openStore(dir);
    try {
      session(store, "claude:a", NOW);
      const picture = png(40);
      const update = {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: picture } }],
        rawOutput: [{ type: "image", source: { type: "base64", media_type: "image/png", data: picture } }],
      } as SessionUpdate;
      const first = store.appendEvent("claude:a", update, NOW);
      store.appendEvent("claude:a", { ...update, toolCallId: "t2" } as SessionUpdate, NOW);
      store.appendEvent(
        "claude:a",
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "t3",
          rawOutput: { _meta: { "codex/toolSurface": { screenshot: { url: `data:image/jpeg;base64,${png(30, 7)}` } } } },
        } as SessionUpdate,
        NOW,
      );

      for (const { body } of rawBodies(dir, "claude:a")) {
        expect(body.length).toBeLessThan(1024);
        expect(body).not.toContain(picture.slice(0, 64));
      }
      const stored = JSON.parse(rawBodies(dir, "claude:a")[0]!.body) as { rawOutput: { source: { type: string; media_type: string; uri: string } }[] };
      expect(stored.rawOutput[0]!.source).toMatchObject({ type: "linkshell-blob", media_type: "image/png" });
      expect(stored.rawOutput[0]!.source.uri.startsWith(BLOB_URI_PREFIX)).toBe(true);
      // The content picture and both raw copies are the same bytes: one file. The data URL is the second.
      expect(blobFiles(dir)).toHaveLength(2);
      expect(store.blobs.getBase64(stored.rawOutput[0]!.source.uri)).toBe(picture);
      // The client-facing picture index is unchanged: only content pictures are numbered.
      expect(imageOf(first, 0, store.blobs)?.data).toBe(picture);
      expect(imageOf(first, 1, store.blobs)).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("leaves pictures at or below the inline threshold inline", () => {
    const blobs = new BlobStore(undefined);
    const small = "A".repeat(INLINE_BLOB_THRESHOLD);
    const update = { sessionUpdate: "tool_call_update", toolCallId: "t", rawOutput: [{ type: "image", source: { type: "base64", media_type: "image/png", data: small } }] } as SessionUpdate;
    expect(blobs.externalizeUpdate(update)).toBe(update);
  });
});

describe("dropRedundantRawOutput", () => {
  it("cuts a raw string the content says in full, and Claude's raw pictures when content shows one", () => {
    const text = "line\n".repeat(400);
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      content: [{ type: "content", content: { type: "text", text: `\`\`\`console\n${text}\`\`\`` } }],
      rawOutput: text,
    } as SessionUpdate;
    const slim = dropRedundantRawOutput(update) as { rawOutput: string };
    expect(slim.rawOutput.length).toBeLessThan(300);
    // Not a repeat: kept.
    const other = { ...update, rawOutput: "other\n".repeat(400) } as SessionUpdate;
    expect(dropRedundantRawOutput(other)).toBe(other);
    // No text in content: the raw string is what a client shows, kept.
    const bare = { sessionUpdate: "tool_call_update", toolCallId: "t", rawOutput: text } as SessionUpdate;
    expect(dropRedundantRawOutput(bare)).toBe(bare);
    const pictured = {
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", uri: `${BLOB_URI_PREFIX}${"a".repeat(64)}` } }],
      rawOutput: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png(40) } }],
    } as SessionUpdate;
    expect((dropRedundantRawOutput(pictured) as { rawOutput: unknown }).rawOutput).toEqual([{ type: "image", source: { type: "omitted", media_type: "image/png" } }]);
  });
});

/** A cold Claude session with legacy inline pictures, repeated raw strings and edits whose input the UI reads. */
function seedColdSession(store: HostStore, dir: string, id: string, updatedAt: number): void {
  session(store, id, updatedAt);
  const ts = updatedAt - 60_000;
  const log = "ok 1 - test\n".repeat(600);
  const updates: SessionUpdate[] = [
    { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "run the tests and take a screenshot" } },
    { sessionUpdate: "tool_call", toolCallId: "bash", title: "Bash", kind: "execute", status: "in_progress", rawInput: { command: "pnpm test", description: "Run tests" } },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "bash",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `\`\`\`console\n${log}\`\`\`` } }],
      rawOutput: log,
    },
    { sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit", status: "completed", rawInput: { file_path: "/tmp/a.ts", old_string: "a".repeat(5000), new_string: "b".repeat(5000) } },
    { sessionUpdate: "tool_call", toolCallId: "shot", title: "screenshot", kind: "other", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "shot", status: "completed" },
    // A raw result that is the only output the client has: must stay.
    { sessionUpdate: "tool_call", toolCallId: "ag", title: "run", kind: "execute", status: "completed", rawOutput: { output: "x\n".repeat(6000) } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
  ];
  for (const [i, update] of updates.entries()) store.appendEvent(id, update, ts + i, true);
  // The screenshot's completion as a host before externalization stored it: both pictures inline.
  const picture = png(60, 3);
  writeLegacy(dir, id, 6, {
    sessionUpdate: "tool_call_update",
    toolCallId: "shot",
    status: "completed",
    content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: picture } }],
    rawOutput: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png(80, 4) } }],
  } as SessionUpdate);
}

describe("cold-session slimming", () => {
  it("shrinks a cold session's rows while its timeline, seqs and pages stay the same", () => {
    const dir = tempDir();
    const store = openStore(dir);
    try {
      seedColdSession(store, dir, "claude:cold", NOW - 10 * DAY);
      const before = visible(store, "claude:cold");
      const seqsBefore = rawBodies(dir, "claude:cold").map((r) => r.seq);
      const bytesBefore = rawBodies(dir, "claude:cold").reduce((a, r) => a + r.body.length, 0);
      const pageBefore = store.pageStart("claude:cold", 9, { minEvents: 2, minBytes: 1, maxEvents: 3, maxBytes: 1 << 20, eventBytes: 40 * 1024, eventOverhead: 160 });
      const subscribedBefore = store.readEvents("claude:cold", 4).map((e) => e.seq);

      const result = store.slimColdSessions(NOW, { budgetMs: Infinity });
      expect(result).toMatchObject({ slimmedSessions: 1, more: false });
      expect(result.slimmedRows).toBe(2);

      const after = rawBodies(dir, "claude:cold");
      expect(after.map((r) => r.seq)).toEqual(seqsBefore);
      const bytesAfter = after.reduce((a, r) => a + r.body.length, 0);
      expect(bytesAfter).toBeLessThan(bytesBefore / 3);
      expect(visible(store, "claude:cold")).toBe(before);
      expect(store.pageStart("claude:cold", 9, { minEvents: 2, minBytes: 1, maxEvents: 3, maxBytes: 1 << 20, eventBytes: 40 * 1024, eventOverhead: 160 })).toBe(pageBefore);
      expect(store.readEvents("claude:cold", 4).map((e) => e.seq)).toEqual(subscribedBefore);
      // The picture clients see still resolves; the edit's input and the only-output raw result are intact.
      const shot = store.readEvent("claude:cold", 6)!;
      expect(imageOf(shot, 0, store.blobs)?.data).toBe(png(60, 3));
      expect((store.readEvent("claude:cold", 4)!.update as { rawInput: { old_string: string } }).rawInput.old_string).toHaveLength(5000);
      expect((store.readEvent("claude:cold", 7)!.update as { rawOutput: { output: string } }).rawOutput.output).toHaveLength(12000);

      // Idempotent: nothing left to do, and a forced second pass changes nothing.
      expect(store.slimColdSessions(NOW, { budgetMs: Infinity }).slimmedSessions).toBe(0);
      const db = new DatabaseSync(join(dir, "state.db"));
      db.prepare("DELETE FROM driver_state WHERE key = 'slimmed-seq'").run();
      db.close();
      expect(store.slimColdSessions(NOW, { budgetMs: Infinity }).slimmedRows).toBe(0);
    } finally {
      store.close();
    }
  });

  it("leaves recent, running and attached sessions alone, and archived ones are slimmed at any age", () => {
    const dir = tempDir();
    const store = openStore(dir);
    try {
      seedColdSession(store, dir, "claude:recent", NOW - 2 * DAY);
      seedColdSession(store, dir, "claude:running", NOW - 10 * DAY);
      store.patchSession("claude:running", { state: "running" });
      seedColdSession(store, dir, "claude:attached", NOW - 10 * DAY);
      seedColdSession(store, dir, "claude:archived", NOW - 1 * DAY);
      store.patchSession("claude:archived", { archived: true });
      const untouched = ["claude:recent", "claude:running", "claude:attached"].map((id) => JSON.stringify(rawBodies(dir, id)));

      const result = store.slimColdSessions(NOW, { budgetMs: Infinity, excludeIds: new Set(["claude:attached"]) });
      expect(result.slimmedSessions).toBe(1);
      expect(["claude:recent", "claude:running", "claude:attached"].map((id) => JSON.stringify(rawBodies(dir, id)))).toEqual(untouched);
      expect(rawBodies(dir, "claude:archived")[5]!.body.length).toBeLessThan(1024);
    } finally {
      store.close();
    }
  });

  it("works in slices within its budget and resumes where it stopped", () => {
    const dir = tempDir();
    const store = openStore(dir);
    try {
      session(store, "claude:big", NOW - 10 * DAY);
      for (let i = 0; i < 120; i++) {
        store.appendEvent("claude:big", { sessionUpdate: "tool_call", toolCallId: `t${i}`, title: "shot", kind: "other", status: "completed" }, NOW - 10 * DAY);
      }
      for (let i = 0; i < 120; i++) {
        writeLegacy(dir, "claude:big", i + 1, {
          sessionUpdate: "tool_call",
          toolCallId: `t${i}`,
          title: "shot",
          kind: "other",
          status: "completed",
          content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: png(200, i % 250) } }],
        } as SessionUpdate);
      }
      const before = visible(store, "claude:big");
      let calls = 0;
      let rows = 0;
      const durations: number[] = [];
      for (;;) {
        calls++;
        const started = performance.now();
        const result = store.slimColdSessions(NOW, { budgetMs: 5 });
        durations.push(performance.now() - started);
        rows += result.slimmedRows;
        if (!result.more) break;
        expect(calls).toBeLessThan(500);
      }
      // A slice ends at most one row (about a millisecond here) past its deadline; a commit that happens to
      // checkpoint the WAL adds an fsync, so only the typical slice is held to the budget.
      durations.sort((a, b) => a - b);
      expect(durations[durations.length >> 1]!).toBeLessThan(5 + 5);
      expect(durations.at(-1)!).toBeLessThan(150);
      expect(calls).toBeGreaterThan(1);
      expect(rows).toBe(120);
      expect(visible(store, "claude:big")).toBe(before);
      expect(rawBodies(dir, "claude:big").every((r) => r.body.length < 1024)).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("blob pruning", () => {
  it("removes only blobs no event names, never a named one, whatever the budget", () => {
    const dir = tempDir();
    const store = openStore(dir, { maxBlobBytes: 1 });
    try {
      session(store, "claude:keep", NOW);
      session(store, "claude:gone", NOW);
      const image = (data: string) => ({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "image/png", data } }) as SessionUpdate;
      store.appendEvent("claude:keep", image(png(30, 1)), NOW);
      store.appendEvent("claude:gone", image(png(30, 2)), NOW);
      store.blobs.putBase64(png(30, 3)); // Named by nothing.
      const old = new Date(Date.now() - 2 * 60 * 60_000);
      for (const name of blobFiles(dir)) utimesSync(join(dir, "blobs", name), old, old);
      expect(blobFiles(dir)).toHaveLength(3);

      // Before the log has been scanned nothing is removed, even far over the 1-byte budget.
      expect(store.runMaintenance(Date.now(), { idle: false }).prunedBlobs).toBe(0);
      expect(blobFiles(dir)).toHaveLength(3);

      store.removeSession("claude:gone");
      expect(store.reclaimStorage(Date.now(), { budgetMs: Infinity }).more).toBe(false);
      expect(store.runMaintenance(Date.now(), { idle: false }).prunedBlobs).toBe(2);
      const left = blobFiles(dir);
      expect(left).toHaveLength(1);
      expect(imageOf(store.readEvents("claude:keep", 0)[0]!, 0, store.blobs)?.data).toBe(png(30, 1));

      // A blob written moments ago (its event may be on its way) is never an orphan yet.
      store.blobs.putBase64(png(30, 4));
      expect(store.runMaintenance(Date.now(), { idle: false }).prunedBlobs).toBe(0);
    } finally {
      store.close();
    }
  });

  it("keeps blobs named by events written while a scan is in progress", () => {
    const dir = tempDir();
    const store = openStore(dir);
    try {
      session(store, "claude:a", NOW);
      session(store, "claude:z", NOW);
      for (let i = 0; i < 2_500; i++) store.appendEvent("claude:z", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } }, NOW);
      // A slice whose deadline passes after the first batch: the scan is past "claude:a".
      const realNow = Date.now.bind(Date);
      let calls = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + (calls++ === 0 ? 0 : 60_000));
      try {
        expect(store.reclaimStorage(realNow(), { budgetMs: 10 }).more).toBe(true);
      } finally {
        clock.mockRestore();
      }
      store.appendEvent("claude:a", { sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "image/png", data: png(30, 9) } } as SessionUpdate, NOW);
      while (store.reclaimStorage(Date.now(), { budgetMs: Infinity }).more);
      const old = new Date(Date.now() - 2 * 60 * 60_000);
      for (const name of blobFiles(dir)) utimesSync(join(dir, "blobs", name), old, old);
      expect(store.runMaintenance(Date.now(), { idle: false }).prunedBlobs).toBe(0);
      expect(blobFiles(dir)).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

/** A state.db made the way hosts before auto_vacuum made theirs, with `mb` MB written and then freed. */
function bloatedLegacyDb(dir: string, mb: number): string {
  const path = join(dir, "state.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA auto_vacuum = NONE; PRAGMA journal_mode = WAL; CREATE TABLE filler (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");
  db.close();
  const store = openStore(dir);
  session(store, "claude:kept", NOW);
  store.appendEvent("claude:kept", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still here" } }, NOW);
  store.close();
  const raw = new DatabaseSync(path);
  const insert = raw.prepare("INSERT INTO filler (body) VALUES (?)");
  raw.exec("BEGIN");
  for (let i = 0; i < mb * 16; i++) insert.run("y".repeat(64 * 1024));
  raw.exec("COMMIT");
  raw.exec("DELETE FROM filler; PRAGMA wal_checkpoint(TRUNCATE);");
  raw.close();
  return path;
}

const pragma = (path: string, name: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const value = Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
  db.close();
  return value;
};

describe("startup VACUUM", () => {
  it("converts a bloated legacy database to incremental auto-vacuum and shrinks it", async () => {
    const dir = tempDir();
    const path = bloatedLegacyDb(dir, 20);
    expect(pragma(path, "auto_vacuum")).toBe(0);
    const sizeBefore = statSync(path).size;
    const logs: string[] = [];
    const result = await vacuumStateDbAtStartup(path, { log: (m) => logs.push(m) });
    expect(result.run).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(logs.join("\n")).toMatch(/startup VACUUM: .* in \d+ ms/);
    expect(pragma(path, "auto_vacuum")).toBe(2);
    expect(statSync(path).size).toBeLessThan(sizeBefore / 4);

    // Then maintenance gives freed pages back as it goes.
    const store = openStore(dir);
    try {
      expect(store.readEvents("claude:kept", 0)).toHaveLength(1);
      session(store, "claude:junk", NOW);
      for (let i = 0; i < 80; i++) store.appendEvent("claude:junk", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "z".repeat(100_000) } }, NOW, false);
      store.runMaintenance(Date.now(), { idle: true });
      const grown = statSync(path).size;
      store.removeSession("claude:junk");
      while (store.reclaimStorage(Date.now(), { budgetMs: Infinity }).more);
      store.runMaintenance(Date.now(), { idle: true });
      expect(statSync(path).size).toBeLessThan(grown / 2);
    } finally {
      store.close();
    }
    // Once incremental, never again.
    expect(planStartupVacuum(path)).toMatchObject({ run: false, reason: "already incremental" });
  });

  it("is skipped when there is little to reclaim, too much to rewrite, or too little disk", async () => {
    const dir = tempDir();
    const path = bloatedLegacyDb(dir, 20);
    expect(planStartupVacuum(path, { maxLiveBytes: 1024 })).toMatchObject({ run: false });
    expect(planStartupVacuum(path, { maxLiveBytes: 1024 }).reason).toMatch(/^live data/);
    expect(planStartupVacuum(path, { diskFree: () => 0 })).toMatchObject({ run: false, reason: "not enough free disk" });
    expect((await vacuumStateDbAtStartup(path, { diskFree: () => 0 })).run).toBe(false);
    expect(pragma(path, "auto_vacuum")).toBe(0);

    const small = tempDir();
    const smallPath = bloatedLegacyDb(small, 0);
    expect(planStartupVacuum(smallPath)).toMatchObject({ run: false, reason: "little free space to reclaim" });
    expect(planStartupVacuum(join(small, "missing.db"))).toMatchObject({ run: false, reason: "no database" });
  });

  it("is skipped, leaving the database as it was, while another connection holds a write lock", async () => {
    const dir = tempDir();
    const path = bloatedLegacyDb(dir, 20);
    const other = new DatabaseSync(path);
    other.exec("BEGIN IMMEDIATE");
    try {
      const result = await vacuumStateDbAtStartup(path);
      expect(result.run).toBe(false);
      expect(result.reason).toMatch(/^failed/);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(pragma(path, "auto_vacuum")).toBe(0);
  });
});

// Opt-in (`LINKSHELL_STORAGE_BENCH=1`): builds a ~100 MB log of the real database's shape and reports slice times.
describe.skipIf(!process.env.LINKSHELL_STORAGE_BENCH)("storage reclaim benchmark", () => {
  it("slims a ~100 MB fixture in slices that stay within their budget", () => {
    const dir = tempDir();
    const store = openStore(dir);
    const sessions = 20;
    const perSession = 60;
    try {
      for (let s = 0; s < sessions; s++) {
        const id = `claude:bench-${s}`;
        session(store, id, NOW - 30 * DAY);
        for (let i = 0; i < perSession; i++) {
          store.appendEvent(id, { sessionUpdate: "tool_call", toolCallId: `t${i}`, title: "shot", kind: "other", status: "completed" }, NOW - 30 * DAY);
        }
        const db = new DatabaseSync(join(dir, "state.db"));
        const upd = db.prepare("UPDATE events SET body = ? WHERE session_id = ? AND seq = ?");
        const meta = db.prepare("UPDATE event_meta SET bytes = ? WHERE session_id = ? AND seq = ?");
        db.exec("BEGIN");
        for (let i = 0; i < perSession; i++) {
          const body = JSON.stringify({
            sessionUpdate: "tool_call",
            toolCallId: `t${i}`,
            title: "shot",
            kind: "other",
            status: "completed",
            content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: png(64, (s * perSession + i) % 251) } }],
            rawOutput: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png(20, (s + i) % 251) } }],
          });
          upd.run(body, id, i + 1);
          meta.run(Buffer.byteLength(body), id, i + 1);
        }
        db.exec("COMMIT");
        db.close();
      }
      const sizeMb = statSync(join(dir, "state.db")).size / 1048576;
      const budgetMs = 100;
      const durations: number[] = [];
      let rows = 0;
      for (;;) {
        const started = performance.now();
        const { more, slimmedRows } = store.reclaimStorage(Date.now(), { budgetMs });
        durations.push(performance.now() - started);
        rows += slimmedRows;
        if (!more) break;
      }
      const sorted = [...durations].sort((a, b) => a - b);
      console.log(
        `[bench] ${sizeMb.toFixed(0)} MB fixture, ${rows} rows slimmed: ${durations.length} slices of ${budgetMs} ms budget; ` +
          `p50 ${sorted[sorted.length >> 1]!.toFixed(1)} ms, max ${sorted.at(-1)!.toFixed(1)} ms, total ${durations.reduce((a, b) => a + b, 0).toFixed(0)} ms`,
      );
      expect(sizeMb).toBeGreaterThan(80);
      expect(rows).toBe(sessions * perSession);
      // A slice overruns its deadline by at most the one row it started (a few ms).
      expect(sorted.at(-1)!).toBeLessThan(budgetMs * 1.5);
    } finally {
      store.close();
    }
  }, 120_000);
});

