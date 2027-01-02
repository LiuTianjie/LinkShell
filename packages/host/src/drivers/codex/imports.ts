import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readRolloutTail, type RolloutFile } from "./rollout-file.js";

/**
 * Codex (the desktop app) copies another agent's sessions in as Codex threads: each Claude Code
 * transcript it imports becomes a thread with the same title, the same first message and the
 * session's creation time. LinkShell already shows the original under its own agent, so such a
 * copy is a second listing of one conversation, not a Codex session, until a turn is run in it.
 *
 * Codex records every copy in `<CODEX_HOME>/external_agent_session_imports.json`
 * (`records[].imported_thread_id`, `source_path`, `imported_at`), and the copied turns carry the
 * ids `external-import-turn-<n>`. Both are undocumented; a missing or unreadable ledger means
 * "no copies known", so nothing is hidden by mistake.
 */
export const IMPORTS_LEDGER = "external_agent_session_imports.json";
const IMPORTED_TURN = "external-import-turn-";

export interface ImportedThread {
  /** The other agent's session file it was copied from. */
  sourcePath?: string;
  /** When Codex copied it (ms). */
  importedAt?: number;
}

export class CodexImports {
  private ledger?: { stamp: string; threads: Map<string, ImportedThread> };

  constructor(private readonly codexHome: () => string) {}

  /** The import record of a thread Codex copied in from another agent, read from the ledger as it is now. */
  importOf(threadId: string): ImportedThread | undefined {
    return this.threads().get(threadId);
  }

  /** Parsed again only when the file changes; looking costs one stat. */
  private threads(): Map<string, ImportedThread> {
    const path = join(this.codexHome(), IMPORTS_LEDGER);
    let stamp: string;
    try {
      const stat = statSync(path);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.ledger = undefined;
      return new Map();
    }
    if (this.ledger?.stamp === stamp) return this.ledger.threads;
    const threads = new Map<string, ImportedThread>();
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { records?: unknown };
      for (const record of Array.isArray(parsed.records) ? parsed.records : []) {
        if (!record || typeof record !== "object") continue;
        const { imported_thread_id: id, source_path: sourcePath, imported_at: importedAt } = record as Record<string, unknown>;
        if (typeof id !== "string" || !id) continue;
        threads.set(id, {
          ...(typeof sourcePath === "string" ? { sourcePath } : {}),
          ...(typeof importedAt === "number" && Number.isFinite(importedAt) ? { importedAt: importedAt * 1000 } : {}),
        });
      }
    } catch {
      // Being written, or a shape this host doesn't know: no copies known.
    }
    this.ledger = { stamp, threads };
    return threads;
  }
}

/** The last part of a rollout read to find its latest turn: a turn's start and end lines are small. */
const TAIL_BYTES = 256 * 1024;

/**
 * Whether a copied thread has had a turn of Codex's own since (someone went on with it in Codex):
 * its latest turn is then not one of the copied ones. Undefined: the rollout couldn't be read.
 */
export async function hasOwnTurns(file: RolloutFile): Promise<boolean | undefined> {
  return readRolloutTail(file, TAIL_BYTES, (tail) => {
    const start = Math.max(0, tail.size - TAIL_BYTES);
    const text = tail.read(start, tail.size).toString("utf8");
    let latest: string | undefined;
    for (const match of text.matchAll(/"turn_id"\s*:\s*"([^"]+)"/g)) latest = match[1];
    return latest === undefined ? undefined : !latest.startsWith(IMPORTED_TURN);
  });
}
