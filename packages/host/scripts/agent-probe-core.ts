// What `agents:probe` is made of, without any of the host's drivers: the allowlist of methods a real agent may be
// sent, a JSON-RPC client over stdio that enforces it, the shape snapshot (keys and types, never values), its
// comparison with a committed baseline, and the record of what a probe left in an agent's data directory.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createReadStream, existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

// ── What may be sent to a real agent ───────────────────────────────

/**
 * Everything a probe may send. A probe that "tries a method to see what comes back" once signed a user out of Grok,
 * so nothing else is ever written to an agent: no session is made or loaded, no prompt, no sign-in or sign-out, no
 * extension method. Codex: the handshake and the two read-only calls the host itself makes when it starts.
 */
export const ALLOWED_METHODS = {
  acp: ["initialize", "session/list"],
  codex: ["initialize", "initialized", "thread/list", "model/list"],
} as const;
export type ProbeFamily = keyof typeof ALLOWED_METHODS;

export function assertAllowed(family: ProbeFamily, method: string): void {
  if (!(ALLOWED_METHODS[family] as readonly string[]).includes(method)) {
    throw new Error(`agent probe: "${method}" is not on the ${family} allowlist (${ALLOWED_METHODS[family].join(", ")}); nothing was sent`);
  }
}

// ── JSON-RPC over stdio ────────────────────────────────────────────

export class ProbeRpcError extends Error {
  constructor(readonly code: number | undefined, message: string) {
    super(message);
  }
}

export interface ProbeLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

const live = new Set<ChildProcess>();
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    // Its own process group (detached), so what the agent started goes with it and nothing of the host's does.
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {}
}
process.once("exit", () => { for (const child of live) killGroup(child, "SIGKILL"); });

/** One agent process started by the probe. Every message that names a method passes `assertAllowed` first. */
export class ProbeConnection {
  readonly pid: number | undefined;
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  private ended: string | undefined;
  /** Never started (not installed, not executable): there is no exit to wait for. */
  private unstarted = false;
  private stderrTail = "";

  constructor(private readonly family: ProbeFamily, launch: ProbeLaunch) {
    this.child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    this.pid = this.child.pid;
    live.add(this.child);
    this.child.stdin!.on("error", () => {});
    this.child.stderr!.on("data", (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000); });
    createInterface({ input: this.child.stdout! }).on("line", (line) => this.receive(line));
    this.child.once("error", (error) => { this.unstarted = this.child.pid === undefined; live.delete(this.child); this.end(error.message); });
    this.child.once("exit", (code, signal) => { live.delete(this.child); this.end(`exited (${signal ?? code})`); });
  }

  /** The agent's last words on stderr, for the console only: never part of a snapshot. */
  get lastStderr(): string {
    return this.stderrTail.trim().split("\n").slice(-3).join(" | ");
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    assertAllowed(this.family, method);
    if (this.ended) return Promise.reject(new Error(`agent ${this.ended}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    assertAllowed(this.family, method);
    this.write({ method, params });
  }

  async close(): Promise<void> {
    const exited = new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null || this.unstarted) resolve();
      else this.child.once("exit", () => resolve());
    });
    const within = (ms: number) => Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref())]);
    this.child.stdin!.end();
    if (!(await within(2000))) {
      killGroup(this.child, "SIGTERM");
      if (!(await within(2000))) {
        killGroup(this.child, "SIGKILL");
        await within(2000);
      }
    }
    await this.sweep();
  }

  /** What the agent started itself (MCP servers, a relaunched copy of itself) is in its process group and can outlive it. */
  private async sweep(): Promise<void> {
    if (!this.pid || process.platform === "win32") return;
    try {
      process.kill(-this.pid, "SIGTERM");
    } catch {
      return; // nothing left in the group
    }
    await new Promise((done) => setTimeout(done, 300));
    try { process.kill(-this.pid, "SIGKILL"); } catch {}
  }

  private write(message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown }): void {
    // The one place bytes leave for the agent: a second check, so a new caller cannot go around the allowlist.
    if (message.method !== undefined) assertAllowed(this.family, message.method);
    // Codex's JSONL transport leaves the version field out; ACP agents expect it.
    this.child.stdin!.write(`${JSON.stringify(this.family === "codex" ? message : { jsonrpc: "2.0", ...message })}\n`);
  }

  private receive(line: string): void {
    let message: { id?: unknown; method?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return; // a banner on stdout
    }
    if (!message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      // The agent asking the client for something (a file, a terminal): the probe offers nothing.
      if (message.id !== undefined) this.write({ id: message.id as number, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const waiting = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!waiting) return;
    this.pending.delete(message.id as number);
    clearTimeout(waiting.timer);
    if (message.error) waiting.reject(new ProbeRpcError(typeof message.error.code === "number" ? message.error.code : undefined, String(message.error.message ?? "error")));
    else waiting.resolve(message.result);
  }

  private end(reason: string): void {
    if (this.ended) return;
    this.ended = reason;
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(`agent ${this.ended}${this.lastStderr ? `: ${this.lastStderr}` : ""}`));
      this.pending.delete(id);
    }
  }
}

/** `<command> --version`, reduced to the version number: the rest of that line is not ours to keep. */
export function agentVersion(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, args, { env, cwd, timeout: 20_000 }, (_error, stdout, stderr) => {
      resolve(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(`${stdout}\n${stderr}`)?.[0]);
    });
  });
}

/** Where a command on PATH leads, hop by hop: the entry itself, each symbolic link's target, the file in the end. */
export function linkChain(path: string): string[] {
  const chain = [path];
  let current = path;
  for (let hop = 0; hop < 16; hop += 1) {
    let target: string;
    try {
      target = readlinkSync(current);
    } catch {
      break;
    }
    current = resolve(dirname(current), target);
    chain.push(current);
  }
  try {
    const real = realpathSync(current);
    if (!chain.includes(real)) chain.push(real);
  } catch {}
  return chain;
}

/**
 * Which agents the paths to a binary name. A fallback command is a generic word (`agent` is Cursor's fallback, and a
 * link Grok installs to an old Grok): the probe starts one only when its path names its own agent and no other.
 * The home directory is left out, so a user called like an agent names nothing.
 */
export function agentsNamedIn(chain: readonly string[], id: string, ids: readonly string[], home: string): { own: boolean; others: string[] } {
  // The file in the end is named by its canonical path, where the home directory can be spelled differently (/private/var).
  const homes = [home];
  try { homes.push(realpathSync(home)); } catch {}
  const outside = (path: string) => { const under = homes.find((prefix) => path.startsWith(prefix)); return under ? path.slice(under.length) : path; };
  const words = new Set(chain.flatMap((path) => outside(path).toLowerCase().split(/[^a-z0-9]+/)));
  return { own: words.has(id.toLowerCase()), others: ids.filter((other) => other !== id && words.has(other.toLowerCase())) };
}

/** Claude run from inside a Claude session, or with another endpoint's settings, is not the user's Claude. */
export function withoutClaudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/i.test(name)));
}

// ── Shapes: keys and types, never values ───────────────────────────

/** What must not reach a snapshot whatever an agent puts in a key or an id. */
export interface Private {
  home: string;
  user: string;
}

const REDACTED = "<redacted>";
// Account names every CI image and container has: a capability called "runner" is not somebody's name.
const GENERIC_USERS = new Set(["runner", "runneradmin", "root", "ubuntu", "admin", "user", "node", "builder"]);

/** A key or an id as the agent named it, unless it could be a path, an address, an identifier or the user's name. */
export function safeName(name: string, secret: Private): string {
  const lower = name.toLowerCase();
  const user = secret.user.toLowerCase();
  if (
    name.length === 0 || name.length > 64 ||
    !/^[A-Za-z0-9_.$:/-]+$/.test(name) ||
    /^[/~.]|^[A-Za-z]:|\.\.|\/\//.test(name) ||
    /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name) || /[0-9a-f]{16,}/i.test(name) || /\d{6,}/.test(name) ||
    (secret.home.length > 1 && lower.includes(secret.home.toLowerCase())) ||
    (user.length >= 3 && !GENERIC_USERS.has(user) && lower.includes(user))
  ) return REDACTED;
  return name;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const sorted = (names: Iterable<string>) => [...new Set(names)].sort();

/** The keys of an object, each made safe. */
export function keysOf(value: unknown, secret: Private): string[] {
  return isRecord(value) ? sorted(Object.keys(value).map((key) => safeName(key, secret))) : [];
}

/**
 * Key paths of a value with what is there, by type. With `switches`, a boolean is kept as it is: a capability on or
 * off is the agent's, where a boolean elsewhere (its `_meta`) can be one of the user's settings. A path that holds
 * different things from one list member to the next names them all, so the result does not depend on their order.
 */
export type Shape = Record<string, boolean | string>;

export function shapeOf(value: unknown, secret: Private, options: { switches?: boolean; depth?: number } = {}): Shape {
  const seen = new Map<string, Set<boolean | string>>();
  const put = (path: string, what: boolean | string) => { if (path) seen.set(path, (seen.get(path) ?? new Set()).add(what)); };
  const visit = (node: unknown, path: string, left: number) => {
    if (typeof node === "boolean") put(path, options.switches ? node : "boolean");
    else if (node === null) put(path, "null");
    else if (Array.isArray(node)) {
      put(path, "array");
      if (left > 0) for (const item of node) if (isRecord(item)) for (const [key, child] of Object.entries(item)) visit(child, `${path}[].${safeName(key, secret)}`, left - 1);
    } else if (isRecord(node)) {
      const entries = Object.entries(node);
      if (entries.length === 0 || left === 0) put(path, "object");
      if (left > 0) for (const [key, child] of entries) visit(child, path ? `${path}.${safeName(key, secret)}` : safeName(key, secret), left - 1);
    } else put(path, typeof node);
  };
  visit(value, "", options.depth ?? 5);
  return Object.fromEntries([...seen].sort(([a], [b]) => a.localeCompare(b)).map(([path, kinds]) => {
    const only = kinds.size === 1 ? [...kinds][0]! : undefined;
    return [path, only ?? [...new Set([...kinds].map((kind) => (typeof kind === "boolean" ? "boolean" : kind)))].sort().join("|")];
  }));
}

/** The union of the keys of a list of objects, with the first level of `_meta`. No value is kept. */
export function memberKeys(items: unknown, secret: Private): string[] {
  const keys = new Set<string>();
  for (const item of Array.isArray(items) ? items : []) {
    if (!isRecord(item)) continue;
    for (const [key, value] of Object.entries(item)) {
      keys.add(safeName(key, secret));
      if (key === "_meta" && isRecord(value)) for (const inner of Object.keys(value)) keys.add(`_meta.${safeName(inner, secret)}`);
    }
  }
  return sorted(keys);
}

export type Presence = "none" | "some";
export const presence = (count: number): Presence => (count > 0 ? "some" : "none");

// ── Snapshots ──────────────────────────────────────────────────────

export interface AcpInitializeShape {
  protocolVersion: number | string;
  resultKeys: string[];
  capabilities: Shape;
  agentInfoKeys: string[];
  authMethods: { id: string; keys: string[] }[];
  meta: Shape;
}

export function acpInitializeShape(result: unknown, secret: Private): AcpInitializeShape {
  const raw = isRecord(result) ? result : {};
  const methods = Array.isArray(raw.authMethods) ? raw.authMethods.filter(isRecord) : [];
  return {
    protocolVersion: typeof raw.protocolVersion === "number" ? raw.protocolVersion : raw.protocolVersion === undefined ? "missing" : typeof raw.protocolVersion,
    resultKeys: keysOf(raw, secret),
    // ACP 1 names them agentCapabilities / agentInfo, ACP 2 capabilities / info.
    capabilities: shapeOf(raw.agentCapabilities ?? raw.capabilities ?? {}, secret, { switches: true }),
    agentInfoKeys: keysOf(raw.agentInfo ?? raw.info, secret),
    authMethods: methods
      // ACP 2 calls the id methodId.
      .map((method) => ({ id: safeName(String(method.id ?? method.methodId ?? ""), secret), keys: keysOf(method, secret) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    meta: shapeOf(raw._meta ?? {}, secret, { depth: 3 }),
  };
}

export interface ListShape {
  /** Whether `initialize` said the agent lists sessions at all. */
  declared: boolean;
  ok?: boolean;
  /** Why there is no list: the agent wants a sign-in first, or something else. The check is skipped, not failed. */
  unavailable?: "signed-out" | "error";
  errorCode?: number;
  resultKeys?: string[];
  items?: Presence;
  itemKeys?: string[];
}

export function listShape(result: unknown, member: string, secret: Private): ListShape {
  const raw = isRecord(result) ? result : {};
  const items = Array.isArray(raw[member]) ? raw[member] : [];
  return { declared: true, ok: true, resultKeys: keysOf(raw, secret), items: presence(items.length), itemKeys: memberKeys(items, secret) };
}

export function listFailure(error: unknown): ListShape {
  const code = error instanceof ProbeRpcError ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const signedOut = /auth|sign.?in|log.?in|credential|unauthori[sz]ed|未登录|登录/i.test(message);
  return { declared: true, ok: false, unavailable: signedOut ? "signed-out" : "error", ...(code === undefined ? {} : { errorCode: code }) };
}

export interface LayoutShape {
  /** Where the session ids came from: the agent's own list, or (no list to be had) its session folders. */
  source: "list" | "disk";
  sessions: Presence;
  /** Share of those sessions found where the driver looks, 0–1. Below 1, the agent keeps sessions somewhere new. */
  hitRate?: number;
  /** Which of the layouts the driver knows hold anything. */
  populated?: Record<string, Presence>;
}

export function hitRate(ids: readonly string[], found: (id: string) => boolean): number | undefined {
  if (!ids.length) return undefined;
  return Math.floor((ids.filter(found).length / ids.length) * 100) / 100;
}

export interface Snapshot {
  agent: string;
  family: "acp" | "codex" | "claude";
  /** For the reader, never compared: which version and platform the shape was taken from. */
  info: { agentVersion: string; platform: string };
  /** Needs no sign-in and no data of the user's: what CI compares too. */
  initialize?: Record<string, unknown>;
  /** Needs the developer's own sign-in and data directories. */
  local?: Record<string, unknown>;
}

/** Throws when a snapshot holds what looks like somebody's data: the last check before a baseline is written. */
export function assertNoUserData(snapshot: unknown, secret: Private): void {
  const problems: string[] = [];
  const check = (text: string, where: string) => {
    if (text === REDACTED) return;
    const lower = text.toLowerCase();
    const user = secret.user.toLowerCase();
    if (secret.home.length > 1 && lower.includes(secret.home.toLowerCase())) problems.push(`${where}: home directory`);
    else if (user.length >= 3 && !GENERIC_USERS.has(user) && lower.includes(user)) problems.push(`${where}: user name`);
    else if (/^[/~]|^[A-Za-z]:\\|\/Users\/|\/home\//.test(text)) problems.push(`${where}: path`);
    else if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(text)) problems.push(`${where}: address`);
    else if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(text) || (text.match(/[A-Za-z0-9+/_=-]{32,}/g) ?? []).some((run) => /\d/.test(run))) problems.push(`${where}: identifier or token`);
    else if (/\s/.test(text) && text.length > 24) problems.push(`${where}: free text`);
  };
  const visit = (node: unknown, where: string) => {
    if (typeof node === "string") check(node, where);
    else if (Array.isArray(node)) node.forEach((item, index) => visit(item, `${where}[${index}]`));
    else if (isRecord(node)) for (const [key, value] of Object.entries(node)) { check(key, `${where} key`); visit(value, `${where}.${key}`); }
  };
  visit(snapshot, "snapshot");
  if (problems.length) throw new Error(`agent probe: the snapshot may hold user data and was not written:\n  ${problems.join("\n  ")}`);
}

// ── Comparing with a baseline ──────────────────────────────────────

export interface Comparison {
  /** What differs from the baseline: any line here fails the run. */
  differences: string[];
  /** Worth reading, not a failure. */
  notes: string[];
}

const show = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * `initializeOnly` leaves `local` out: without a sign-in and the user's data there is nothing to compare it with.
 * Fields named `info` are never compared. Three things only fail in one direction, because the other is the user's
 * data changing and not the agent: a hit rate that fell, a record type never seen before, sessions that are gone.
 */
export function compareSnapshots(baseline: Snapshot, current: Snapshot, options: { initializeOnly?: boolean } = {}): Comparison {
  const differences: string[] = [];
  const notes: string[] = [];
  if (baseline.info.agentVersion !== current.info.agentVersion) notes.push(`version ${baseline.info.agentVersion} → ${current.info.agentVersion}`);

  const walk = (was: unknown, now: unknown, path: string) => {
    const leaf = path.split(".").pop()!;
    if (leaf === "info") return;
    if (leaf === "hitRate") {
      // No rate at the baseline (no sessions then) stands for 1: every session found is what the driver expects.
      if (typeof now === "number" && now < (typeof was === "number" ? was : 1)) differences.push(`! ${path}: ${show(was ?? "none")} → ${now} (sessions the agent has are not where the driver looks)`);
      else if (now !== was) notes.push(`${path}: ${show(was ?? "none")} → ${show(now ?? "none")}`);
      return;
    }
    // The user made their first session since the baseline: their data, not the agent's change.
    if (["items", "sessions", "transcripts"].includes(leaf) && was === "none" && now === "some") {
      notes.push(`${path}: none → some`);
      return;
    }
    if (leaf === "recordTypes" && isRecord(was) && isRecord(now)) {
      const known = new Set([...(Array.isArray(was.read) ? was.read : []), ...(Array.isArray(was.unread) ? was.unread : [])]);
      for (const type of Array.isArray(now.unread) ? now.unread : []) if (!known.has(type)) differences.push(`+ ${path}: ${show(type)} (a record type the driver does not read and the baseline has not seen)`);
      return;
    }
    if (Array.isArray(was) && Array.isArray(now)) {
      const keyed = [...was, ...now].every((item) => isRecord(item) && typeof item.id === "string");
      if (keyed) {
        const before = new Map(was.map((item: { id: string }) => [item.id, item]));
        const after = new Map(now.map((item: { id: string }) => [item.id, item]));
        for (const id of before.keys()) if (!after.has(id)) differences.push(`- ${path}: ${id}`);
        for (const [id, item] of after) {
          if (!before.has(id)) differences.push(`+ ${path}: ${id}`);
          else walk(before.get(id), item, `${path}[${id}]`);
        }
        return;
      }
      for (const item of was) if (!now.some((other) => show(other) === show(item))) differences.push(`- ${path}: ${show(item)}`);
      for (const item of now) if (!was.some((other) => show(other) === show(item))) differences.push(`+ ${path}: ${show(item)}`);
      return;
    }
    if (isRecord(was) && isRecord(now)) {
      // No sessions (or threads, or models) this time: their keys cannot be compared, and "none" is reported on its own.
      const empty = now.items === "none" || was.items === "none";
      for (const key of sorted([...Object.keys(was), ...Object.keys(now)])) {
        if (empty && key === "itemKeys") continue;
        const next = path ? `${path}.${key}` : key;
        // Absent with no sessions to rate: the rule for a rate decides, not the one for a key that came or went.
        if (key === "hitRate") { walk(was[key], now[key], next); continue; }
        if (!(key in now)) { if (key !== "info") differences.push(`- ${next}: ${show(was[key])}`); }
        else if (!(key in was)) { if (key !== "info") differences.push(`+ ${next}: ${show(now[key])}`); }
        else walk(was[key], now[key], next);
      }
      return;
    }
    if (show(was) !== show(now)) differences.push(`~ ${path}: ${show(was)} → ${show(now)}`);
  };

  walk(baseline.initialize ?? {}, current.initialize ?? {}, "initialize");
  if (!options.initializeOnly) walk(baseline.local ?? {}, current.local ?? {}, "local");
  return { differences, notes };
}

/**
 * Two sets of baselines, each compared only with its own kind. `local`: the versions installed on a developer's
 * computer, with what needs their sign-in and data. `latest`: what upstream's newest release declares at `initialize`
 * in a new home directory, which is all CI can see. Comparing CI's @latest with a developer's installed version would
 * fail on the developer being behind, not on upstream changing.
 */
export const BASELINE_SETS = { local: ".", latest: "latest" } as const;
export type BaselineSet = keyof typeof BASELINE_SETS;

export function baselineSet(name: string | undefined): BaselineSet {
  if (name === undefined) return "local";
  if (!Object.hasOwn(BASELINE_SETS, name)) throw new Error(`agent probe: no baseline set "${name}" (${Object.keys(BASELINE_SETS).join(", ")})`);
  return name as BaselineSet;
}

/** What `--update` writes: an initialize-only run keeps the baseline's `local`, and record types once seen stay known. */
export function mergedBaseline(baseline: Snapshot | undefined, current: Snapshot, options: { initializeOnly?: boolean } = {}): Snapshot {
  const merged: Snapshot = { ...current };
  if (options.initializeOnly && baseline?.local) merged.local = baseline.local;
  const was = baseline?.local?.recordTypes;
  const now = merged.local?.recordTypes;
  if (isRecord(was) && isRecord(now)) {
    const union = (key: string) => sorted([...(Array.isArray(was[key]) ? (was[key] as string[]) : []), ...(Array.isArray(now[key]) ? (now[key] as string[]) : [])]);
    merged.local = { ...merged.local, recordTypes: { ...now, read: union("read"), unread: union("unread").filter((type) => !union("read").includes(type)) } };
  }
  return merged;
}

// ── Probes ─────────────────────────────────────────────────────────

export interface Probed {
  snapshot: Snapshot;
  /** Said on the console next to the comparison; never part of a snapshot. */
  warnings: string[];
}

export interface ProbeOptions {
  launch: ProbeLaunch;
  /** From `--version`. */
  version: string;
  /** The host's own version, as the client's in the handshake. */
  clientVersion: string;
  secret: Private;
  /** Only what needs no sign-in and none of the user's data. */
  initializeOnly?: boolean;
  /** Told the pid of the process the probe starts, so the caller can account for it. */
  onStart?: (pid: number) => void;
}

/** What the host's ACP connection says of itself (`drivers/acp/connection.ts`): an agent may answer by what the client can do. */
function acpInitializeParams(clientVersion: string): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true }, terminal: true, auth: { terminal: true }, elicitation: { form: {}, url: {} },
      session: { notices: {}, compaction: {}, configOptions: { boolean: {} } }, subagents: {}, plan: {},
      nes: { jump: {}, searchAndReplace: {} }, positionEncodings: ["utf-16", "utf-8", "utf-32"],
      _meta: { "subagent-transcript": true },
    },
    clientInfo: { name: "linkshell", title: "LinkShell", version: clientVersion },
  };
}

async function connected<T>(family: ProbeFamily, options: ProbeOptions, run: (connection: ProbeConnection) => Promise<T>): Promise<T> {
  const connection = new ProbeConnection(family, options.launch);
  if (connection.pid) options.onStart?.(connection.pid);
  try {
    return await run(connection);
  } finally {
    await connection.close();
  }
}

/** Every page of a list, by the same allowed method. */
async function pages(connection: ProbeConnection, method: string, params: Record<string, unknown>, member: string): Promise<Record<string, unknown>> {
  const all: unknown[] = [];
  let first: Record<string, unknown> | undefined;
  let cursor: unknown;
  for (let page = 0; page < 20; page += 1) {
    const answer = await connection.request(method, { ...params, ...(cursor ? { cursor } : {}) });
    const result = isRecord(answer) ? answer : {};
    first ??= result;
    if (Array.isArray(result[member])) all.push(...(result[member] as unknown[]));
    cursor = result.nextCursor;
    if (typeof cursor !== "string" || !cursor) break;
  }
  return { ...first, [member]: all };
}

const idsOf = (items: unknown, key: string) => (Array.isArray(items) ? items : []).flatMap((item) => (isRecord(item) && typeof item[key] === "string" ? [item[key]] : []));

/** A list that cannot be had (signed out, or refused) is a check skipped and said so; the probe goes on. */
async function readList(connection: ProbeConnection, method: string, params: Record<string, unknown>, member: string, secret: Private, warnings: string[]): Promise<{ shape: ListShape; items: unknown[] | undefined }> {
  try {
    const answer = await pages(connection, method, params, member);
    return { shape: listShape(answer, member, secret), items: answer[member] as unknown[] };
  } catch (error) {
    const shape = listFailure(error);
    warnings.push(`${method} ${shape.unavailable === "signed-out" ? "needs a sign-in" : "failed"} (${error instanceof Error ? error.message : String(error)}): its shape is not checked`);
    return { shape, items: undefined };
  }
}

function layoutWarnings(layout: LayoutShape | undefined, warnings: string[]): void {
  if (layout?.source === "disk") warnings.push("no list from the agent: the layout check counts the session folders on disk instead");
  if (layout?.hitRate !== undefined && layout.hitRate < 1) warnings.push(`ALERT: only ${Math.round(layout.hitRate * 100)}% of its sessions are where the driver looks: its storage may have moved`);
}

/**
 * `initialize`, then `session/list` if the agent says it lists sessions, then the agent is closed. `layout` is the
 * check of one agent's folders against the ids it listed (undefined: no list could be had).
 */
export async function probeAcp(agent: string, options: ProbeOptions & { layout?: (listed: string[] | undefined) => LayoutShape | undefined }): Promise<Probed> {
  const warnings: string[] = [];
  return connected("acp", options, async (connection) => {
    const answer = await connection.request("initialize", acpInitializeParams(options.clientVersion));
    const result = isRecord(answer) ? answer : {};
    // An agent with no version flag says its version here; only something shaped like one is kept.
    const about = result.agentInfo ?? result.info;
    const declaredVersion = isRecord(about) && typeof about.version === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(about.version) ? about.version : undefined;
    const snapshot: Snapshot = { agent, family: "acp", info: { agentVersion: options.version === "unknown" ? declaredVersion ?? "unknown" : options.version, platform: process.platform }, initialize: { ...acpInitializeShape(result, options.secret) } };
    if (options.initializeOnly) return { snapshot, warnings };

    const capabilities = result.agentCapabilities ?? result.capabilities;
    const sessions = isRecord(capabilities) ? (isRecord(result.agentCapabilities) ? (isRecord(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities.list : undefined) : capabilities.session) : undefined;
    const declared = sessions !== undefined && sessions !== null && sessions !== false;
    const list = declared ? await readList(connection, "session/list", {}, "sessions", options.secret, warnings) : { shape: { declared } satisfies ListShape, items: undefined };
    const layout = options.layout?.(list.items ? idsOf(list.items, "sessionId") : undefined);
    layoutWarnings(layout, warnings);
    snapshot.local = { sessionList: list.shape, ...(layout ? { layout } : {}) };
    return { snapshot, warnings };
  });
}

/**
 * Codex's app-server over stdio: the handshake, then the host's own two read-only calls (`drivers/codex/driver.ts`),
 * threads from the state database and the models, and the rollout files by name.
 */
export async function probeCodex(options: ProbeOptions & { codexHome: string }): Promise<Probed> {
  const warnings: string[] = [];
  return connected("codex", options, async (connection) => {
    const result = await connection.request("initialize", {
      clientInfo: { name: "linkshell", title: "LinkShell", version: options.clientVersion },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, 15_000);
    connection.notify("initialized", {});
    const snapshot: Snapshot = { agent: "codex", family: "codex", info: { agentVersion: options.version, platform: process.platform }, initialize: { resultKeys: keysOf(result, options.secret) } };
    if (options.initializeOnly) return { snapshot, warnings };

    const threads = await readList(connection, "thread/list", { limit: 50, archived: false, modelProviders: [], useStateDbOnly: true }, "data", options.secret, warnings);
    const models = await readList(connection, "model/list", { includeHidden: false }, "data", options.secret, warnings);
    const rollouts = codexRollouts(options.codexHome);
    const ids = idsOf(threads.items, "id");
    const layout: LayoutShape | undefined = threads.items ? { source: "list", sessions: presence(ids.length) } : undefined;
    const rate = hitRate(ids, (id) => rollouts.ids.has(id.toLowerCase()));
    if (layout && rate !== undefined) layout.hitRate = rate;
    layoutWarnings(layout, warnings);
    const files = rollouts.jsonl + rollouts.zst;
    snapshot.local = {
      threadList: threads.shape,
      modelList: models.shape,
      rollouts: { jsonl: presence(rollouts.jsonl), zst: presence(rollouts.zst), info: { zstShare: files ? Math.round((rollouts.zst / files) * 100) / 100 : 0 } },
      ...(layout ? { layout } : {}),
    };
    return { snapshot, warnings };
  });
}

/** Claude is not started beyond `--version`: what can change under the driver is what it writes to its transcripts. */
export async function probeClaude(options: Pick<ProbeOptions, "version" | "initializeOnly"> & { claudeHome: string }): Promise<Probed> {
  const snapshot: Snapshot = { agent: "claude", family: "claude", info: { agentVersion: options.version, platform: process.platform } };
  if (options.initializeOnly) return { snapshot, warnings: [] };
  const { transcripts, types } = await claudeRecordTypes(options.claudeHome);
  snapshot.local = { transcripts: presence(transcripts), recordTypes: claudeRecordShape(types) };
  return { snapshot, warnings: transcripts ? [] : ["no transcripts under projects/: record types are not checked"] };
}

// ── Reading only names from the user's data directories ────────────

export function namesIn(directory: string): string[] {
  try {
    return readdirSync(directory).sort();
  } catch {
    return [];
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Grok's sessions by the two layouts the driver knows (`drivers/acp/agents/grok.ts`): 1.x groups them by working
 * directory under `sessions/<encoded cwd>/<id>`, 2.x keeps `agent-host/sessions/<id>`. Without a list from Grok
 * (signed out), the ids are every folder under its home that looks like a session (a UUID holding `summary.json`),
 * wherever it is: one outside both layouts is the storage having moved again.
 */
export function grokLayout(grokHome: string, listed: readonly string[] | undefined): LayoutShape {
  const flat = new Set(namesIn(join(grokHome, "agent-host", "sessions")));
  const grouped = new Set(namesIn(join(grokHome, "sessions")).flatMap((group) => namesIn(join(grokHome, "sessions", group))));
  let ids = listed;
  if (!ids) {
    const found = new Set<string>();
    const skip = new Set(["bin", "bundled", "vendor", "node_modules", "logs", "docs", "downloads", "completions", "dashboard"]);
    const visit = (directory: string, left: number) => {
      for (const name of namesIn(directory)) {
        if (skip.has(name)) continue;
        const path = join(directory, name);
        if (!isDirectory(path)) continue;
        if (UUID.test(name) && existsSync(join(path, "summary.json"))) found.add(name);
        else if (left > 0) visit(path, left - 1);
      }
    };
    visit(grokHome, 3);
    ids = [...found];
  }
  const rate = hitRate(ids, (id) => flat.has(id) || grouped.has(id));
  return {
    source: listed ? "list" : "disk",
    sessions: presence(ids.length),
    ...(rate === undefined ? {} : { hitRate: rate }),
    populated: { flat: presence(flat.size), grouped: presence(grouped.size) },
  };
}

/**
 * `agy acp` lists its own sessions and the desktop app's. The driver (`drivers/acp/agy.ts`) places each by where its
 * files are: the CLI's folder (shown) or the desktop's (left to the Antigravity driver). In neither, it cannot say.
 */
export function agyLayout(home: string, listed: readonly string[]): LayoutShape {
  const cli = join(home, ".gemini", "antigravity-cli");
  const desktop = join(home, ".gemini", "antigravity");
  const inCli = (id: string) => existsSync(join(cli, "conversations", `${id}.db`)) || existsSync(join(cli, "brain", id));
  const inDesktop = (id: string) => existsSync(join(desktop, "brain", id)) || existsSync(join(desktop, "conversations", `${id}.pb`)) || existsSync(join(desktop, "conversations", `${id}.db`));
  const rate = hitRate(listed, (id) => inCli(id) || inDesktop(id));
  return {
    source: "list",
    sessions: presence(listed.length),
    ...(rate === undefined ? {} : { hitRate: rate }),
    populated: { cli: presence(listed.filter(inCli).length), desktop: presence(listed.filter(inDesktop).length) },
  };
}

/** Codex's rollout files by name only: how many are compressed, and the thread ids they carry. */
export function codexRollouts(codexHome: string): { jsonl: number; zst: number; ids: Set<string> } {
  const result = { jsonl: 0, zst: 0, ids: new Set<string>() };
  const visit = (directory: string, left: number) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) { if (left > 0) visit(join(directory, entry.name), left - 1); continue; }
      const match = /^rollout-.+-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl(\.zst)?$/i.exec(entry.name);
      if (!match) continue;
      if (match[2]) result.zst += 1; else result.jsonl += 1;
      result.ids.add(match[1]!.toLowerCase());
    }
  };
  visit(join(codexHome, "sessions"), 4);
  visit(join(codexHome, "archived_sessions"), 4);
  return result;
}

/** The record types `drivers/claude/transcript.ts` reads (`transcriptLine`); every other type it passes over. */
export const CLAUDE_READ_RECORD_TYPES = ["ai-title", "assistant", "attachment", "custom-title", "system", "user"] as const;

/** The `type` of every line of the newest transcripts under `<claudeHome>/projects`; nothing else of a line is kept. */
export async function claudeRecordTypes(claudeHome: string, newest = 40): Promise<{ transcripts: number; types: string[] }> {
  const projects = join(claudeHome, "projects");
  const files = namesIn(projects)
    .flatMap((project) => namesIn(join(projects, project)).filter((name) => name.endsWith(".jsonl")).map((name) => join(projects, project, name)))
    .map((path) => { try { return { path, at: statSync(path).mtimeMs }; } catch { return undefined; } })
    .filter((file) => file !== undefined)
    .sort((a, b) => b.at - a.at)
    .slice(0, newest);
  const types = new Set<string>();
  for (const file of files) {
    for await (const line of createInterface({ input: createReadStream(file.path), crlfDelay: Infinity })) {
      if (!line) continue;
      let type: unknown;
      try {
        type = (JSON.parse(line) as { type?: unknown }).type;
      } catch {
        continue; // a line still being written
      }
      types.add(typeof type === "string" && /^[a-z][a-z0-9_-]{0,47}$/i.test(type) ? type : "<malformed>");
    }
  }
  return { transcripts: files.length, types: sorted(types) };
}

export function claudeRecordShape(types: readonly string[]): { read: string[]; unread: string[] } {
  const read = new Set<string>(CLAUDE_READ_RECORD_TYPES);
  return { read: types.filter((type) => read.has(type)), unread: types.filter((type) => !read.has(type)) };
}

// ── What a probe leaves behind ─────────────────────────────────────

/**
 * A place where starting an agent can leave something: a folder's entries, or the keys of an object in a JSON file.
 * `owned` says how an addition is known to be the probe's own, the only kind `--cleanup` removes; without it an
 * addition is only reported, since another process of the user's can add to the same folder while the probe runs.
 */
export type TraceWatch =
  | { kind: "entries"; path: string; owned?: "slug" | "pid" | "idle-chat" | "empty-folder" }
  | { kind: "keys"; path: string; member: string; owned?: "cwd" };

/** What identifies a probe's own additions: where it was started, the processes it started, and when. */
export interface ProbeRun {
  cwd: string;
  pids: readonly number[];
  /** Milliseconds; nothing older is the probe's. */
  since: number;
}

export type TraceState = Record<string, string[]>;

const watchId = (watch: TraceWatch) => (watch.kind === "keys" ? `${watch.path}#${watch.member}` : watch.path);

function jsonMember(watch: Extract<TraceWatch, { kind: "keys" }>): Record<string, unknown> {
  try {
    const member = (JSON.parse(readFileSync(watch.path, "utf8")) as Record<string, unknown>)[watch.member];
    return isRecord(member) ? member : {};
  } catch {
    return {};
  }
}

export function traceState(watches: readonly TraceWatch[]): TraceState {
  return Object.fromEntries(watches.map((watch) => [watchId(watch), watch.kind === "keys" ? Object.keys(jsonMember(watch)).sort() : namesIn(watch.path)]));
}

export interface Trace {
  watch: TraceWatch;
  name: string;
}

export function addedTraces(watches: readonly TraceWatch[], before: TraceState, after: TraceState): Trace[] {
  return watches.flatMap((watch) => {
    const had = new Set(before[watchId(watch)] ?? []);
    return (after[watchId(watch)] ?? []).filter((name) => !had.has(name)).map((name) => ({ watch, name }));
  });
}

export const describeTrace = (trace: Trace) => (trace.watch.kind === "keys" ? `${trace.watch.path}: key ${trace.name}` : join(trace.watch.path, trace.name));

/** The folder name Gemini gave a directory in `projects.json`: its `tmp/<name>` and `history/<name>` belong to it. */
export function geminiProjectFolder(projectsFile: string, directory: string): string | undefined {
  const name = jsonMember({ kind: "keys", path: projectsFile, member: "projects" })[directory];
  return typeof name === "string" && name && name === basename(name) && name !== "." && name !== ".." ? name : undefined;
}

function bornSince(path: string, since: number): boolean {
  try {
    const stat = statSync(path);
    // Some filesystems keep no creation time; the last change is then the closest thing. Whole seconds: some keep no finer.
    return (stat.birthtimeMs || stat.ctimeMs) >= Math.floor(since / 1000) * 1000;
  } catch {
    return false;
  }
}

/**
 * Gemini writes a chat file as soon as it starts, before anything is asked: a header, and its own `<session_context>`
 * message. A file with no more than that holds no conversation of anybody's.
 */
export function geminiChatIsIdle(path: string): boolean {
  try {
    if (statSync(path).size > 256 * 1024) return false;
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
    return lines.length > 0 && lines.every((line) => {
      if (!isRecord(line)) return false;
      if (typeof line.sessionId === "string" && !("type" in line) && !("$set" in line)) return true; // the header
      const set = line.$set;
      if (!isRecord(set) || Object.keys(line).length !== 1) return false;
      const messages = set.messages === undefined ? [] : set.messages;
      return Array.isArray(messages) && messages.length <= 1 && messages.every((message) => JSON.stringify(message).includes("<session_context>"));
    });
  } catch {
    return false;
  }
}

/**
 * The additions that are provably the probe's:
 * - the key an agent wrote for the probe's working directory (Gemini registers the folder it is started in), and the
 *   folders it named after that key's value;
 * - a file named with the pid of a process the probe started (Copilot's and agy's per-process logs);
 * - the chat file Gemini opened when the probe started it, if nothing was ever said in it, and a folder it made in
 *   the probe's directory's own folder and put nothing in.
 * Nothing else is: another process of the user's can add to the same folders at the same time.
 */
export function ownTraces(added: readonly Trace[], run: ProbeRun): Trace[] {
  const slugs = new Set<string>();
  const own = added.filter((trace) => {
    if (trace.watch.kind !== "keys" || trace.watch.owned !== "cwd" || trace.name !== run.cwd) return false;
    const slug = geminiProjectFolder(trace.watch.path, run.cwd);
    if (slug) slugs.add(slug);
    return true;
  });
  for (const trace of added) {
    if (trace.watch.kind !== "entries" || !trace.watch.owned) continue;
    const path = join(trace.watch.path, trace.name);
    const mine =
      trace.watch.owned === "slug" ? slugs.has(trace.name)
      : trace.watch.owned === "pid" ? bornSince(path, run.since) && run.pids.some((pid) => new RegExp(`(^|\\D)${pid}(\\D|$)`).test(trace.name))
      : trace.watch.owned === "idle-chat" ? bornSince(path, run.since) && geminiChatIsIdle(path)
      : bornSince(path, run.since) && isDirectory(path) && namesIn(path).length === 0;
    if (mine) own.push(trace);
  }
  return own;
}

/** Removes the probe's own additions, and only those; everything else is returned as kept. */
export function removeOwnTraces(added: readonly Trace[], run: ProbeRun): { removed: Trace[]; kept: Trace[] } {
  const removed = ownTraces(added, run);
  for (const trace of removed) {
    const watch = trace.watch;
    if (watch.kind === "entries") {
      rmSync(join(watch.path, trace.name), { recursive: true, force: true });
      continue;
    }
    const text = readFileSync(watch.path, "utf8");
    const file = JSON.parse(text) as Record<string, Record<string, unknown>>;
    delete file[watch.member]![trace.name];
    // Written beside the file and renamed over it: the agent never reads half of it.
    const temporary = `${watch.path}.probe-${process.pid}`;
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}${text.endsWith("\n") ? "\n" : ""}`, { mode: statSync(watch.path).mode });
    renameSync(temporary, watch.path);
  }
  return { removed, kept: added.filter((trace) => !removed.includes(trace)) };
}
