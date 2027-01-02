import { existsSync, watch as fsWatch, type FSWatcher } from "node:fs";

/**
 * Where an agent keeps what its session list is read from. A change under
 * `dir` to a file `relevant` accepts (a path relative to `dir`) may change the
 * list; nothing else can, except time (see DiscoveryWatcher.due).
 */
export interface DiscoveryWatch {
  dir: string;
  relevant?(file: string): boolean;
}

type Watch = typeof fsWatch;

interface Entry {
  key: string;
  watchers: FSWatcher[];
  /** The agent's files changed since the last listing started (or it never ran). */
  dirty: boolean;
  /** The last listing had a session running or waiting: time alone can end that (a turn's quiet window, a process gone). */
  busy: boolean;
}

/**
 * Decides which agents the periodic discovery re-lists. An agent whose
 * records are watched is listed again only after they changed, or while the
 * last listing showed a session in a turn, so an idle computer reads nothing.
 * An agent without a watch, or whose directory can't be watched, is listed on
 * every tick as before.
 *
 * Only where fs.watch follows a tree natively (FSEvents, ReadDirectoryChangesW):
 * Linux's recursive watch walks the tree and adds an inotify watch per folder.
 */
export class DiscoveryWatcher {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly watch: Watch = fsWatch,
    private readonly enabled = process.platform === "darwin" || process.platform === "win32",
  ) {}

  /** Whether the agent must be listed now. `specs` undefined: the driver has nothing to watch. */
  due(agent: string, specs: DiscoveryWatch[] | undefined): boolean {
    if (!this.enabled || !specs?.length) return true;
    const entry = this.ensure(agent, specs);
    if (!entry) return true;
    return entry.dirty || entry.busy;
  }

  /** The listing is starting: changes from here on call for another. */
  started(agent: string): void {
    const entry = this.entries.get(agent);
    if (entry) entry.dirty = false;
  }

  /** What the listing found; a failed one (`busy` undefined) is tried again on the next tick. */
  finished(agent: string, busy: boolean | undefined): void {
    const entry = this.entries.get(agent);
    if (!entry) return;
    if (busy === undefined) entry.dirty = true;
    else entry.busy = busy;
  }

  close(): void {
    for (const entry of this.entries.values()) this.closeEntry(entry);
    this.entries.clear();
  }

  private ensure(agent: string, specs: DiscoveryWatch[]): Entry | undefined {
    const key = specs.map((spec) => spec.dir).join("\0");
    const existing = this.entries.get(agent);
    if (existing?.key === key) return existing;
    if (existing) {
      this.closeEntry(existing);
      this.entries.delete(agent);
    }
    // A folder the agent hasn't made yet: polled until it exists.
    if (!specs.every((spec) => existsSync(spec.dir))) return undefined;
    const entry: Entry = { key, watchers: [], dirty: true, busy: false };
    try {
      for (const spec of specs) {
        const watcher = this.watch(spec.dir, { recursive: true, persistent: false }, (_event, file) => {
          const name = typeof file === "string" ? file : file ? String(file) : "";
          if (!name || !spec.relevant || spec.relevant(name)) entry.dirty = true;
        });
        // A watch that breaks (the folder removed, too many open files): back to listing on every tick.
        watcher.on("error", () => {
          if (this.entries.get(agent) !== entry) return;
          this.closeEntry(entry);
          this.entries.delete(agent);
        });
        entry.watchers.push(watcher);
      }
    } catch {
      this.closeEntry(entry);
      return undefined;
    }
    this.entries.set(agent, entry);
    return entry;
  }

  private closeEntry(entry: Entry): void {
    for (const watcher of entry.watchers) {
      try { watcher.close(); } catch {}
    }
    entry.watchers = [];
  }
}
