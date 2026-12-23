import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityDriver, resetAntigravityDesktopBoundary } from "../src/drivers/acp/antigravity.js";
import { conversationApp, ListedSessions, readArchivedConversations, summaryTime } from "../src/drivers/acp/antigravity/storage.js";
import type { DiscoveredSession } from "../src/drivers/types.js";

const roots: string[] = [];
const drivers: AntigravityDriver[] = [];

afterEach(async () => {
  while (drivers.length) await drivers.pop()!.stop();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  // A schema the driver doesn't expect opens a breaker shared by the whole process.
  resetAntigravityDesktopBoundary();
});

interface Row {
  id: string;
  modified?: string;
  parent?: string;
  killed?: number;
  agentName?: string;
  depth?: number;
  source?: string;
  appDataDir?: string;
}

interface Layout {
  /** Rows of conversation_summaries; undefined: no database at all. */
  rows?: Row[];
  /** Conversations with a folder in brain/. */
  brain?: string[];
  /** False: no brain/ at all. */
  brainLayer?: boolean;
  /** Leaves these columns out of conversation_summaries. */
  withoutColumns?: string[];
  /** `[conversation, archived]` rows of the search index; undefined: no index. */
  index?: [string, number][];
}

const COLUMNS = ["conversation_id", "title", "last_modified_time", "workspace_uris", "status", "parent_conversation_id", "killed", "agent_name", "nesting_depth", "source", "app_data_dir"];

function writeIndex(db: DatabaseSync, entries: [string, number][]): void {
  // The columns of Antigravity 2.43.0's index (search_schema_version 3) that matter here, in its order.
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, archived UNINDEXED, title, user_body)`);
  db.exec(`DELETE FROM conversations_fts`);
  const insert = db.prepare(`INSERT INTO conversations_fts VALUES (?, ?, ?, ?, ?)`);
  for (const [id, archived] of entries) {
    // One row for the conversation itself, which carries the flag, and its text chunks, which never do.
    insert.run(id, -1, archived, "", "");
    insert.run(id, 0, 0, "", "chunk");
  }
}

function desktop(layout: Layout): { root: string; dataDir: string; driver: AntigravityDriver; log: string[]; removed: string[]; detached: string[]; seen: DiscoveredSession[] } {
  const root = mkdtempSync(join(tmpdir(), "ls-antigravity-storage-"));
  roots.push(root);
  const dataDir = join(root, ".gemini", "antigravity");
  mkdirSync(join(dataDir, "daemon"), { recursive: true });
  if (layout.brainLayer !== false) mkdirSync(join(dataDir, "brain"), { recursive: true });
  for (const id of layout.brain ?? []) {
    const logs = join(dataDir, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nhello\n</USER_REQUEST>" })}\n`);
  }
  if (layout.rows) {
    const columns = COLUMNS.filter((name) => !layout.withoutColumns?.includes(name));
    const db = new DatabaseSync(join(dataDir, "conversation_summaries.db"));
    db.exec(`CREATE TABLE conversation_summaries (${columns.map((name) => `${name}${name === "conversation_id" ? " TEXT PRIMARY KEY" : ""}`).join(", ")})`);
    const insert = db.prepare(`INSERT INTO conversation_summaries (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
    for (const row of layout.rows) {
      const values: Record<string, string | number> = {
        conversation_id: row.id,
        title: `title of ${row.id}`,
        last_modified_time: row.modified ?? "2026-12-17 12:00:00.123456+00:00",
        workspace_uris: JSON.stringify([`file://${root}`]),
        status: "CASCADE_RUN_STATUS_IDLE",
        parent_conversation_id: row.parent ?? "",
        killed: row.killed ?? 0,
        agent_name: row.agentName ?? "",
        nesting_depth: row.depth ?? 0,
        source: row.source ?? "",
        app_data_dir: row.appDataDir ?? "antigravity",
      };
      insert.run(...columns.map((name) => values[name]!));
    }
    if (layout.index) writeIndex(db, layout.index);
    db.close();
  }
  // PATH "" keeps the driver off any installed ACP binary; HOME keeps it off this computer's own Antigravity data and logs.
  const driver = new AntigravityDriver({ hostVersion: "test", env: { PATH: "", HOME: root, ANTIGRAVITY_APP_DATA_DIR: dataDir } });
  drivers.push(driver);
  const log: string[] = [];
  const removed: string[] = [];
  const detached: string[] = [];
  const seen: DiscoveredSession[] = [];
  (driver as unknown as { host: unknown }).host = {
    log: (message: string) => log.push(message),
    removed: (_agent: string, nativeId: string) => removed.push(nativeId),
    detached: (_agent: string, nativeId: string) => detached.push(nativeId),
    sessionSeen: (_agent: string, session: DiscoveredSession) => seen.push(session),
    update: () => {},
    follow: async () => {},
    state: () => ({ get: () => undefined, set: () => {} }),
  };
  return { root, dataDir, driver, log, removed, detached, seen };
}

describe("what a summaries row says of a conversation's app", () => {
  it("knows the values Antigravity 2.43.0 and agy 1.5.31 write, and calls every other one unrecognised", () => {
    expect(conversationApp("", "antigravity")).toBe("desktop");
    expect(conversationApp("", "antigravity-ide")).toBe("desktop");
    expect(conversationApp("", "antigravity-cli")).toBe("cli");
    expect(conversationApp("CORTEX_TRAJECTORY_SOURCE_CLI", "antigravity-cli")).toBe("cli");
    expect(conversationApp("CORTEX_TRAJECTORY_SOURCE_CLI", "")).toBe("cli");
    expect(conversationApp("", "")).toBe("unmarked");
    expect(conversationApp("", "custom-dir", "custom-dir")).toBe("desktop");
    expect(conversationApp("", "custom-dir")).toBe("unrecognised");
    expect(conversationApp("CORTEX_TRAJECTORY_SOURCE_SDK", "antigravity")).toBe("unrecognised");
    // The two columns contradict each other: neither is believed.
    expect(conversationApp("CORTEX_TRAJECTORY_SOURCE_CLI", "antigravity")).toBe("unrecognised");
  });

  it("reads Go's zero time as no time", () => {
    expect(summaryTime("0001-01-01 00:00:00+00:00")).toBe(0);
    expect(summaryTime("0001-01-01T00:00:00Z")).toBe(0);
    expect(summaryTime("2026-12-17 12:00:00.123456+00:00")).toBe(Date.parse("2026-12-17T12:00:00.123Z"));
    expect(summaryTime("2026-12-17 12:00:00+00:00")).toBe(Date.parse("2026-12-17T12:00:00Z"));
    expect(summaryTime(1_797_000_000_000)).toBe(1_797_000_000_000);
    expect(summaryTime(0)).toBe(0);
    expect(summaryTime("not a time")).toBe(0);
    expect(summaryTime(null)).toBe(0);
  });

  it("replaces the listed sessions on a pass over every directory, and adds to them on one directory's", () => {
    const listed = new ListedSessions();
    const first = listed.pass(true);
    first.saw("a", "/x");
    first.saw("b", "/x");
    first.end();
    expect(listed.ids().sort()).toEqual(["a", "b"]);
    const oneDirectory = listed.pass(false);
    oneDirectory.saw("c", "/y");
    oneDirectory.end();
    expect(listed.ids().sort()).toEqual(["a", "b", "c"]);
    const second = listed.pass(true);
    second.saw("b", "/x");
    expect(listed.has("a")).toBe(true);
    second.end();
    expect(listed.ids()).toEqual(["b"]);
  });
});

describe("Antigravity session availability", () => {
  it("says missing only when the app's records say so", () => {
    const { driver, root } = desktop({
      rows: [
        { id: "top" },
        { id: "top-without-folder" },
        { id: "child", parent: "top", depth: 1, agentName: "swarm" },
        { id: "killed", killed: 1 },
        { id: "agys", source: "CORTEX_TRAJECTORY_SOURCE_CLI", appDataDir: "antigravity-cli" },
      ],
      brain: ["top", "child", "killed", "agys", "folder-without-row"],
    });
    expect(driver.nativeSessionAvailability("top", root)).toBe("available");
    // A new conversation has its folder before the app writes its row.
    expect(driver.nativeSessionAvailability("folder-without-row", root)).toBe("available");
    expect(driver.nativeSessionAvailability("child", root)).toBe("missing");
    expect(driver.nativeSessionAvailability("killed", root)).toBe("missing");
    expect(driver.nativeSessionAvailability("agys", root)).toBe("missing");
    // The database is readable and doesn't have it, and brain/ is there without it: the app deleted it.
    expect(driver.nativeSessionAvailability("deleted", root)).toBe("missing");
    // The app still lists it; where its folder went is not something this code knows.
    expect(driver.nativeSessionAvailability("top-without-folder", root)).toBe("unknown");
    // The host shows it in a turn: files lag that.
    expect(driver.nativeSessionAvailability("deleted", root, true)).toBe("unknown");
  });

  it("says unknown when the data folder or the database is not there to read", () => {
    const noData = desktop({ brainLayer: false });
    rmSync(noData.dataDir, { recursive: true, force: true });
    expect(noData.driver.nativeSessionAvailability("any", noData.root)).toBe("unknown");

    // brain/ alone mixes sessions with every subagent's folder: without the rows neither answer is safe.
    const noDatabase = desktop({ brain: ["has-folder"] });
    expect(noDatabase.driver.nativeSessionAvailability("has-folder", noDatabase.root)).toBe("unknown");
    expect(noDatabase.driver.nativeSessionAvailability("no-folder", noDatabase.root)).toBe("unknown");
  });

  it("says unknown when brain/ is gone as a whole, or the table is empty", () => {
    const noBrain = desktop({ rows: [{ id: "top" }, { id: "child", parent: "top" }], brainLayer: false });
    expect(noBrain.driver.nativeSessionAvailability("top", noBrain.root)).toBe("unknown");
    expect(noBrain.driver.nativeSessionAvailability("not-in-database", noBrain.root)).toBe("unknown");
    // What the row itself says still holds.
    expect(noBrain.driver.nativeSessionAvailability("child", noBrain.root)).toBe("missing");

    const emptied = desktop({ rows: [], brain: ["other"] });
    expect(emptied.driver.nativeSessionAvailability("not-in-database", emptied.root)).toBe("unknown");
    expect(emptied.driver.nativeSessionAvailability("other", emptied.root)).toBe("available");
  });

  it("says unknown for everything once the schema is not the one it expects", () => {
    const { driver, root, log } = desktop({
      rows: [{ id: "top" }, { id: "child", parent: "top" }],
      brain: ["top", "child"],
      withoutColumns: ["killed"],
    });
    for (const id of ["top", "child", "not-in-database"]) {
      expect(driver.nativeSessionAvailability(id, root)).toBe("unknown");
    }
    expect(log.some((line) => line.includes("desktop integration degraded"))).toBe(true);
  });

  it("neither hides nor confirms a conversation whose row names an app in values it has never seen, and says so once", async () => {
    const { driver, root, log } = desktop({
      rows: [
        { id: "top" },
        { id: "new-source", source: "CORTEX_TRAJECTORY_SOURCE_SDK" },
        { id: "new-dir", appDataDir: "antigravity-web" },
        { id: "new-dir-again", appDataDir: "antigravity-web" },
        { id: "new-dir-child", appDataDir: "antigravity-web", parent: "top" },
      ],
      brain: ["top", "new-source", "new-dir", "new-dir-again", "new-dir-child"],
    });
    expect(driver.nativeSessionAvailability("new-source", root)).toBe("unknown");
    expect(driver.nativeSessionAvailability("new-dir", root)).toBe("unknown");
    expect(driver.nativeSessionAvailability("new-dir-again", root)).toBe("unknown");
    // What the row does say in values that are known still counts.
    expect(driver.nativeSessionAvailability("new-dir-child", root)).toBe("missing");
    expect(log.filter((line) => line.includes("app_data_dir=antigravity-web"))).toHaveLength(1);
    expect(log.filter((line) => line.includes("source=CORTEX_TRAJECTORY_SOURCE_SDK"))).toHaveLength(1);
    // They stay in the list: an unknown value is no ground to keep a conversation out.
    const listed = await driver.listSessions(20);
    expect(listed.map((session) => session.nativeId).sort()).toEqual(["new-dir", "new-dir-again", "new-source", "top"]);
  });

  it("takes a session the ACP server lists as there, and stops reading absence once it lists one the desktop's data doesn't have", () => {
    const { driver, root, log } = desktop({ rows: [{ id: "top" }, { id: "child", parent: "top" }], brain: ["top", "child"] });
    const internals = driver as unknown as { listedByAcp: ListedSessions; noteAcpStorage(): void };
    expect(driver.nativeSessionAvailability("acp-only", root)).toBe("missing");
    expect(driver.nativeSessionAvailability("gone", root)).toBe("missing");

    const pass = internals.listedByAcp.pass(true);
    pass.saw("top", root);
    pass.saw("child", root);
    pass.saw("acp-only", root);
    pass.end();
    internals.noteAcpStorage();
    expect(driver.nativeSessionAvailability("acp-only", root)).toBe("available");
    // Being listed doesn't make a child a session.
    expect(driver.nativeSessionAvailability("child", root)).toBe("missing");
    // The server keeps sessions somewhere this driver doesn't read: one that isn't in the desktop's data may be there.
    expect(driver.nativeSessionAvailability("gone", root)).toBe("unknown");
    expect(log.filter((line) => line.includes("ACP server lists sessions"))).toHaveLength(1);

    const next = internals.listedByAcp.pass(true);
    next.saw("top", root);
    next.end();
    internals.noteAcpStorage();
    expect(driver.nativeSessionAvailability("gone", root)).toBe("missing");
  });

  it("stops following a session that turns out to be a child without having the host delete it", () => {
    const { driver, root, removed, dataDir } = desktop({ rows: [{ id: "top" }, { id: "becomes-child" }], brain: ["top", "becomes-child"] });
    const internals = driver as unknown as {
      syncDesktopSummaries(): void;
      desktopSessionStates: Map<string, string>;
      desktopRowsCache?: unknown;
    };
    internals.syncDesktopSummaries();
    expect([...internals.desktopSessionStates.keys()].sort()).toEqual(["becomes-child", "top"]);

    const db = new DatabaseSync(join(dataDir, "conversation_summaries.db"));
    db.prepare(`UPDATE conversation_summaries SET parent_conversation_id = ?, nesting_depth = 1 WHERE conversation_id = ?`).run("top", "becomes-child");
    db.close();
    internals.desktopRowsCache = undefined;
    internals.syncDesktopSummaries();

    expect([...internals.desktopSessionStates.keys()]).toEqual(["top"]);
    // Removing is for good; the host hides the session on this answer instead, and can show it again.
    expect(removed).toEqual([]);
    expect(driver.nativeSessionAvailability("becomes-child", root)).toBe("missing");
  });

  it("lists a conversation whose row has no time with no time, not with the year 2001", async () => {
    const { driver } = desktop({
      rows: [{ id: "timed", modified: "2026-12-17 12:00:00+00:00" }, { id: "never", modified: "0001-01-01 00:00:00+00:00" }],
      brain: ["timed", "never"],
    });
    const listed = await driver.listSessions(20);
    expect(listed.map((session) => [session.nativeId, session.updatedAt])).toEqual([
      ["timed", Date.parse("2026-12-17T12:00:00Z")],
      ["never", 0],
    ]);
  });
});

describe("Antigravity archives", () => {
  it("reads the archive flag of every conversation from the app's search index", async () => {
    const { driver, dataDir } = desktop({
      rows: [{ id: "archived" }, { id: "kept" }, { id: "also-archived" }],
      brain: ["archived", "kept", "also-archived"],
      index: [["archived", 1], ["kept", 0], ["also-archived", 1]],
    });
    expect((await driver.archivedSessions()).sort()).toEqual(["also-archived", "archived"]);
    expect(readArchivedConversations(join(dataDir, "conversation_summaries.db"))?.sort()).toEqual(["also-archived", "archived"]);
  });

  it("gives nothing when the index is not there to read", async () => {
    const noIndex = desktop({ rows: [{ id: "top" }], brain: ["top"] });
    expect(await noIndex.driver.archivedSessions()).toEqual([]);
    expect(readArchivedConversations(join(noIndex.dataDir, "conversation_summaries.db"))).toBeUndefined();

    const noDatabase = desktop({ brain: ["top"] });
    expect(await noDatabase.driver.archivedSessions()).toEqual([]);

    // An index without the column, as a later version might make it.
    const reshaped = desktop({ rows: [{ id: "top" }], brain: ["top"] });
    const db = new DatabaseSync(join(reshaped.dataDir, "conversation_summaries.db"));
    db.exec(`CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, state UNINDEXED, body)`);
    db.prepare(`INSERT INTO conversations_fts VALUES (?, ?, ?)`).run("top", "archived", "");
    db.close();
    expect(await reshaped.driver.archivedSessions()).toEqual([]);
  });

  it("doesn't archive again what was unarchived from LinkShell while the index still lags", async () => {
    const { driver, dataDir } = desktop({ rows: [{ id: "one" }, { id: "two" }], brain: ["one", "two"], index: [["one", 1], ["two", 1]] });
    const reindex = (entries: [string, number][]) => {
      const db = new DatabaseSync(join(dataDir, "conversation_summaries.db"));
      writeIndex(db, entries);
      db.close();
    };
    // The app is closed, so it never hears of this; the index keeps saying archived.
    await driver.archive("one", false);
    expect(await driver.archivedSessions()).toEqual(["two"]);
    expect(await driver.archivedSessions()).toEqual(["two"]);
    // The index catches up, and from then on it is followed again.
    reindex([["one", 0], ["two", 1]]);
    expect(await driver.archivedSessions()).toEqual(["two"]);
    reindex([["one", 1], ["two", 1]]);
    expect((await driver.archivedSessions()).sort()).toEqual(["one", "two"]);
  });
});
