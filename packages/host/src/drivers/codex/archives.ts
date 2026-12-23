import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { rolloutThreadId } from "./rollout-file.js";

/**
 * Codex moves archived rollouts out of sessions; absence from a paged thread/list is not evidence of archival.
 * Only the name is read, so a rollout Codex has compressed (`.jsonl.zst`) counts too.
 */
export async function archivedThreadIds(codexHome: string): Promise<string[]> {
  try {
    const entries = await readdir(join(codexHome, "archived_sessions"), { withFileTypes: true });
    // (A set: a rollout being compressed is there in both forms for a moment.)
    return [...new Set(entries.flatMap((entry) => {
      const id = entry.isFile() ? rolloutThreadId(entry.name) : undefined;
      return id ? [id] : [];
    }))];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
