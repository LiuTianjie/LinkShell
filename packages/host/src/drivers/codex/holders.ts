import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * Codex lets one process at a time write a thread: it holds `<CODEX_HOME>/thread-writer-locks/<id>.lock`
 * open (locked) for as long as it has the thread loaded, and removes it when it lets go. A process
 * that dies leaves the file, no longer open. So a thread whose lock file is gone, or open in no
 * process, has no writer: a turn its rollout shows started can't be going on.
 */

/** The paths among `paths` that some process has open, or undefined when that can't be told. */
export type OpenFiles = (paths: string[]) => Promise<Set<string> | undefined>;

/** `lsof` (macOS, Linux): one call for all the files. It exits 1 when one of them is open nowhere. */
export const lsofOpen: OpenFiles = (paths) =>
  new Promise((resolve) => {
    if (process.platform === "win32" || paths.length === 0) return resolve(process.platform === "win32" ? undefined : new Set());
    execFile("lsof", ["-F", "n", "--", ...paths], { timeout: 5_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      const code = (error as { code?: unknown } | null)?.code;
      if (error && code !== 1) return resolve(undefined);
      resolve(new Set(String(stdout).split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1))));
    });
  });

/**
 * The threads among `threadIds` that certainly have no writer. Empty when Codex keeps no writer
 * locks here (an older Codex) or when it can't be told: then nothing is concluded.
 */
export async function unheldThreads(codexHome: string, threadIds: string[], open: OpenFiles = lsofOpen): Promise<Set<string>> {
  const dir = join(codexHome, "thread-writer-locks");
  const unheld = new Set<string>();
  if (threadIds.length === 0 || !existsSync(dir)) return unheld;
  const locked = new Map<string, string>();
  for (const id of threadIds) {
    // (Ids are Codex's UUIDs; anything else is not looked up as a path.)
    if (!/^[\w-]+$/.test(id)) continue;
    const path = join(dir, `${id}.lock`);
    if (!existsSync(path)) {
      unheld.add(id);
      continue;
    }
    // lsof names a file by its real path (a CODEX_HOME behind a symlink, /var → /private/var).
    let real = path;
    try { real = realpathSync(path); } catch { /* Gone meanwhile: looked up as it was named. */ }
    locked.set(real, id);
  }
  if (locked.size === 0) return unheld;
  const opened = await open([...locked.keys()]).catch(() => undefined);
  if (!opened) return unheld;
  for (const [path, id] of locked) if (!opened.has(path)) unheld.add(id);
  return unheld;
}
