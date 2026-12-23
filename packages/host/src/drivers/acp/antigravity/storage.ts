import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { AcpListPass } from "../adapter.js";

// What the AGY and Antigravity drivers read of data neither app documents.
// README.md beside this file lists every source, the values seen in it, and
// what the drivers answer when one isn't as expected.

/** `conversation_summaries.source` of a conversation `agy` started; the desktop app leaves its own empty. */
const CLI_TRAJECTORY_SOURCE = "CORTEX_TRAJECTORY_SOURCE_CLI";
/** `conversation_summaries.app_data_dir`: the name of the folder under `~/.gemini` that holds the conversation. */
const CLI_APP_DATA_DIR = "antigravity-cli";
const DESKTOP_APP_DATA_DIRS: ReadonlySet<string> = new Set(["antigravity", "antigravity-ide"]);

/**
 * Which app a summaries row says a conversation belongs to. `unmarked`: the
 * row says nothing. `unrecognised`: it says something this code has never
 * seen, or its two columns disagree, so it settles nothing either way.
 */
export type ConversationApp = "desktop" | "cli" | "unmarked" | "unrecognised";

/** `desktopDir`: the name of the folder the desktop's data was found in, when it isn't one of the usual two. */
export function conversationApp(source: string, appDataDir: string, desktopDir?: string): ConversationApp {
  const bySource = source === "" ? undefined : source === CLI_TRAJECTORY_SOURCE ? "cli" : "unrecognised";
  const byDir = appDataDir === "" ? undefined
    : appDataDir === CLI_APP_DATA_DIR ? "cli"
    : DESKTOP_APP_DATA_DIRS.has(appDataDir) || appDataDir === desktopDir ? "desktop" : "unrecognised";
  if (bySource && byDir && bySource !== byDir) return "unrecognised";
  return bySource ?? byDir ?? "unmarked";
}

/**
 * Milliseconds of a time in the summaries database, 0 when it records none.
 * The apps write Go's zero time (`0001-01-01 00:00:00+00:00`) for "never",
 * which `Date.parse` reads as the year 2001.
 */
export function summaryTime(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw !== "string") return 0;
  const year = /^\s*(\d{4})-/.exec(raw);
  if (year && Number(year[1]) < 1970) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The sessions the agent's own `session/list` named. A session it lists exists, whatever its files look like. */
export class ListedSessions {
  private listed = new Set<string>();

  has(sessionId: string): boolean {
    return this.listed.has(sessionId);
  }

  ids(): string[] {
    return [...this.listed];
  }

  /** A pass over every directory replaces what was listed; one directory's pass only adds to it. */
  pass(whole: boolean): AcpListPass {
    const seen = whole ? new Set<string>() : this.listed;
    return {
      saw: (sessionId) => {
        seen.add(sessionId);
        this.listed.add(sessionId);
      },
      end: () => {
        this.listed = seen;
      },
    };
  }
}

function columnsOf(db: DatabaseSync, table: "conversation_summaries" | "conversation_parents" | "conversations_fts"): Set<string> {
  const names = (db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[]).map((column) => column.name);
  return new Set(names.filter((name): name is string => typeof name === "string"));
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export interface CliSummaries {
  /** Conversations a row marks as another conversation's child, or as killed. */
  nonTopLevel: Set<string>;
  /** Conversations a row marks as the desktop app's. */
  desktopOwned: Set<string>;
  /** `source=… app_data_dir=…` pairs this code doesn't know. */
  unrecognised: Set<string>;
}

/**
 * `agy`'s own `conversation_summaries.db`. Throws when it can't be opened or
 * read; a column or table it doesn't have is simply not evidence.
 *
 * agy 1.5.31 mirrors the desktop app's conversations into this database and
 * tells them apart by `app_data_dir` alone (`source` is empty on every row).
 * It writes none of the child columns (`parent_conversation_id`,
 * `nesting_depth`, `agent_name`, `killed`, the `conversation_parents` table):
 * they are read because the desktop's database, of the same schema, does fill
 * them, and an empty or absent one means "not a child".
 */
export function readCliSummaries(dbPath: string): CliSummaries {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  try {
    const nonTopLevel = new Set<string>();
    const desktopOwned = new Set<string>();
    const unrecognised = new Set<string>();
    let marksItsOwn = false;
    const columns = columnsOf(db, "conversation_summaries");
    if (columns.has("conversation_id")) {
      const optional = ["parent_conversation_id", "nesting_depth", "agent_name", "killed", "source", "app_data_dir"].filter((name) => columns.has(name));
      const rows = db.prepare(`SELECT ${["conversation_id", ...optional].join(", ")} FROM conversation_summaries`).all() as Record<string, unknown>[];
      for (const row of rows) {
        const id = text(row.conversation_id);
        if (!id) continue;
        if (text(row.parent_conversation_id) || Number(row.nesting_depth) > 0 || text(row.agent_name) || Number(row.killed) > 0) nonTopLevel.add(id);
        const app = conversationApp(text(row.source), text(row.app_data_dir));
        if (app === "cli") marksItsOwn = true;
        else if (app === "desktop") desktopOwned.add(id);
        else if (app === "unrecognised") unrecognised.add(`source=${text(row.source)} app_data_dir=${text(row.app_data_dir)}`);
      }
    }
    try {
      if (columnsOf(db, "conversation_parents").has("conversation_id")) {
        for (const row of db.prepare(`SELECT conversation_id FROM conversation_parents`).all() as Record<string, unknown>[]) {
          const id = text(row.conversation_id);
          if (id) nonTopLevel.add(id);
        }
      }
    } catch {
      // An auxiliary table: what the rows said still stands.
    }
    // "antigravity" only means "not agy's" in a database where agy marks its own rows as its own.
    // If the two apps ever share one folder, every row would carry the same name.
    if (!marksItsOwn) desktopOwned.clear();
    return { nonTopLevel, desktopOwned, unrecognised };
  } finally {
    db.close();
  }
}

/**
 * The conversations the desktop app has archived, from the search index it
 * keeps in `conversation_summaries.db`: `conversations_fts` holds one row per
 * conversation with `chunk_index = -1` whose `archived` is 1 or 0 (Antigravity
 * 2.43.0, `search_schema_version` 3). Undefined when the index can't say.
 */
export function readArchivedConversations(dbPath: string): string[] | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const columns = columnsOf(db, "conversations_fts");
    if (!columns.has("conversation_id") || !columns.has("archived")) return undefined;
    const rows = db.prepare(`SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1`).all() as Record<string, unknown>[];
    return rows.map((row) => text(row.conversation_id)).filter(Boolean);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}
