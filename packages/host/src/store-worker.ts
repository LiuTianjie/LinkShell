import { Worker } from "node:worker_threads";

export interface WorkerMessageHit {
  sessionId: string;
  seq: number;
  ts: number;
  role: "user" | "agent";
  snippet: string;
}

type WorkerPayload =
  | { op: "search"; dbPath: string; query: string; limit: number; budgetMs: number }
  | { op: "quickCheck"; dbPath: string };

type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

// Self-contained inline worker script using only Node built-ins so it works identically under
// Vitest TS sources, compiled ESM dist, CLI bundles, and standalone desktop packages.
// Each task opens a short-lived read-only connection with `mmap_size = 0` and closes it immediately
// before replying so it never retains a file handle that could block Windows checkpoints or cleanup.
const INLINE_READ_WORKER_SCRIPT = `
const { parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

function messageText(update) {
  if (!update || typeof update !== "object") return undefined;
  if (update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") {
    return update.content && update.content.type === "text"
      ? { role: update.sessionUpdate === "user_message_chunk" ? "user" : "agent", text: String(update.content.text || "") }
      : undefined;
  }
  if (update.sessionUpdate !== "ls_message" || update.role === "thought") return undefined;
  const blocks = Array.isArray(update.content) ? update.content : [];
  const text = blocks.map((b) => (b && b.type === "text" ? String(b.text || "") : "")).join("");
  return { role: update.role === "user" ? "user" : "agent", text };
}

function snippetAround(text, at, length) {
  const start = Math.max(0, at - 30);
  const end = Math.min(text.length, at + length + 70);
  return (start > 0 ? "…" : "") + text.slice(start, end).replace(/\\s+/g, " ").trim() + (end < text.length ? "…" : "");
}

function openReadOnly(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  db.exec("PRAGMA mmap_size = 0; PRAGMA query_only = ON;");
  return db;
}

function runSearch(dbPath, query, limit, budgetMs) {
  const results = [];
  if (!query) return { results, truncated: false };
  const db = openReadOnly(dbPath);
  try {
    const needle = query.toLowerCase();
    const like = "%" + JSON.stringify(query).slice(1, -1).replace(/[\\\\%_]/g, "\\\\$&") + "%";
    const sessions = db.prepare("SELECT id FROM sessions WHERE archived = 0 ORDER BY updated_at DESC").all();
    const find = db.prepare(
      "SELECT m.seq AS seq, e.ts AS ts, e.body AS body FROM event_meta m " +
      "JOIN events e ON e.session_id = m.session_id AND e.seq = m.seq " +
      "WHERE m.session_id = ? AND m.kind IN ('user_message_chunk', 'agent_message_chunk', 'ls_message') " +
      "AND m.parent IS NULL AND e.body LIKE ? ESCAPE '\\\\' " +
      "ORDER BY m.seq DESC"
    );
    const deadline = Date.now() + budgetMs;
    for (let index = 0; index < sessions.length; index += 1) {
      const id = sessions[index].id;
      if (results.length >= limit || Date.now() > deadline) {
        return { results, truncated: index < sessions.length };
      }
      for (const row of find.iterate(id, like)) {
        if (Date.now() > deadline) return { results, truncated: true };
        let parsed;
        try {
          parsed = JSON.parse(row.body);
        } catch {
          continue;
        }
        const message = messageText(parsed);
        const at = message ? message.text.toLowerCase().indexOf(needle) : -1;
        if (!message || at < 0) continue;
        results.push({
          sessionId: id,
          seq: row.seq,
          ts: row.ts,
          role: message.role,
          snippet: snippetAround(message.text, at, needle.length),
        });
        break;
      }
    }
    return { results, truncated: false };
  } finally {
    try { db.close(); } catch {}
  }
}

function runQuickCheck(dbPath) {
  const db = openReadOnly(dbPath);
  try {
    const rows = db.prepare("PRAGMA quick_check(1)").all();
    const first = rows[0] ? Object.values(rows[0])[0] : undefined;
    return typeof first === "string" ? first : "unknown";
  } finally {
    try { db.close(); } catch {}
  }
}

parentPort.on("message", (msg) => {
  try {
    if (msg.op === "search") {
      parentPort.postMessage({ id: msg.id, ok: true, result: runSearch(msg.dbPath, msg.query, msg.limit, msg.budgetMs) });
    } else if (msg.op === "quickCheck") {
      parentPort.postMessage({ id: msg.id, ok: true, result: runQuickCheck(msg.dbPath) });
    } else {
      parentPort.postMessage({ id: msg.id, ok: false, error: "unknown worker op" });
    }
  } catch (error) {
    parentPort.postMessage({ id: msg.id, ok: false, error: error && error.message ? String(error.message) : String(error) });
  }
});
`;

const WORKER_IDLE_TIMEOUT_MS = 30_000;

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Lazily spawned read-only SQLite worker thread for heavy non-blocking scans (`searchMessages`,
 * background `quick_check`). Automatically shuts down when idle and never holds open DB handles
 * between requests.
 */
export class StoreReadWorker {
  private worker?: Worker;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private nextId = 1;
  private readonly pending = new Map<number, PendingJob>();
  private closed = false;

  constructor(private readonly dbPath: string) {}

  get usable(): boolean {
    return !this.closed && Boolean(this.dbPath) && this.dbPath !== ":memory:";
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(INLINE_READ_WORKER_SCRIPT, { eval: true });
    worker.unref();
    worker.on("message", (msg: WorkerResponse) => {
      const job = this.pending.get(msg.id);
      if (!job) return;
      this.pending.delete(msg.id);
      clearTimeout(job.timer);
      if (msg.ok) job.resolve(msg.result);
      else job.reject(new Error(msg.error));
      this.scheduleIdleShutdown();
    });
    worker.on("error", (error) => {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      this.disposeWorker();
    });
    worker.on("exit", () => {
      if (this.worker === worker) {
        this.worker = undefined;
        this.failAll(new Error("read worker exited"));
      }
    });
    this.worker = worker;
    return worker;
  }

  private failAll(error: Error): void {
    for (const [id, job] of this.pending) {
      clearTimeout(job.timer);
      this.pending.delete(id);
      job.reject(error);
    }
  }

  private scheduleIdleShutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.pending.size > 0 || !this.worker) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.pending.size === 0) this.disposeWorker();
    }, WORKER_IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private disposeWorker(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const current = this.worker;
    this.worker = undefined;
    if (current) {
      void current.terminate().catch(() => {});
    }
  }

  private call<T>(payload: WorkerPayload, timeoutMs: number): Promise<T> {
    if (!this.usable) return Promise.reject(new Error("read worker unavailable"));
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const id = this.nextId++;
    const worker = this.ensureWorker();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.disposeWorker();
        reject(new Error(`read worker timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      worker.postMessage({ ...payload, id });
    });
  }

  searchMessages(query: string, limit = 20, budgetMs = 400): Promise<{ results: WorkerMessageHit[]; truncated: boolean }> {
    const timeoutMs = Math.max(2_000, budgetMs + 1_500);
    return this.call({ op: "search", dbPath: this.dbPath, query, limit, budgetMs }, timeoutMs);
  }

  quickCheck(timeoutMs = 5_000): Promise<string> {
    return this.call({ op: "quickCheck", dbPath: this.dbPath }, timeoutMs);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("store closed"));
    this.disposeWorker();
  }
}
