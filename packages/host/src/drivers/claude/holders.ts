import { execFile, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { noteUnknown } from "./unknowns.js";

const execFileAsync = promisify(execFile);

// Claude Code records every running process and the session it has open in
// <config>/sessions/<pid>.json. That is how to tell that the desktop app, or
// a `claude` in some terminal, still has a session: its command line needn't
// name it (a session created in that process doesn't appear there).
//
// The record is Claude's own and undocumented. Read from it (2.1.353–355):
// `pid`, `sessionId`, `entrypoint`, `status` + `statusUpdatedAt` (ms),
// `updatedAt` (ms), `procStart` (the process's start as `ps -o lstart` prints
// it in UTC, "Wed Dec 23 02:41:26 2026") and `pidDomain` ("darwin").

export interface SessionHolder {
  pid: number;
  /** How that Claude was started: "claude-desktop", "claude-desktop-3p", "cli", "sdk-ts", … */
  entrypoint?: string;
  /** What that Claude says it is doing: "busy" (a turn, or agents it started in the background), "waiting" (on the user), "idle"; absent in older versions. */
  status?: string;
  /** When it last said so (ms): the record's own stamp, else when the record was written. */
  statusAt?: number;
  /** When its process started, as Claude wrote it: what tells it from a later process given the same pid. */
  procStart?: string;
  /** Whose process ids `pid` is one of ("darwin"; a container or WSL has its own), when Claude says. */
  pidDomain?: string;
}

/** The Claude desktop app, signed in to Claude or set up with another provider ("-3p"). */
export function isDesktopApp(holder: SessionHolder): boolean {
  return holder.entrypoint === "claude-desktop" || !!holder.entrypoint?.startsWith("claude-desktop-");
}

/** What the Claudes holding a session say of themselves, the most demanding first; "unsaid" when one of them doesn't say (an older Claude). */
export type HolderActivity = "waiting" | "busy" | "idle" | "unsaid";

const KNOWN_STATUS = new Set(["busy", "waiting", "idle"]);

export function holdersActivity(holders: readonly SessionHolder[]): HolderActivity {
  let unsaid = holders.length === 0;
  let busy = false;
  for (const { status } of holders) {
    if (status === "waiting") return "waiting";
    if (status === undefined) unsaid = true;
    // A word this driver doesn't know is not "idle": the session counts as in use.
    else if (status !== "idle") busy = true;
  }
  return busy ? "busy" : unsaid ? "unsaid" : "idle";
}

/**
 * A pid counted in another system's numbering (a container's, WSL's) names
 * some other process here, or none: it can't be compared with this system's
 * processes, and must never be sent a signal.
 */
function inAnotherPidDomain(holder: { pidDomain?: string }): boolean {
  return holder.pidDomain !== undefined && holder.pidDomain !== process.platform;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // No permission to signal it still means it exists.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -o lstart` in the C locale and UTC ("Wed Dec  3 02:41:26 2026"), as ms. */
export function parseLstart(text: string): number | undefined {
  const match = /^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(text.trim());
  const month = match ? MONTHS.indexOf(match[1]!) : -1;
  if (!match || month < 0) return undefined;
  return Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]));
}

/** When each of `pids` started, by the system's word; a pid it doesn't answer for is left out. */
function processStarts(pids: number[]): Map<number, number> {
  const starts = new Map<number, number>();
  // (Windows has no ps, and what Claude writes there hasn't been seen: nothing to compare.)
  if (pids.length === 0 || process.platform === "win32") return starts;
  try {
    const { stdout } = spawnSync("/bin/ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], {
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" }, encoding: "utf8", timeout: 3000,
    });
    for (const line of (stdout ?? "").split("\n")) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      const started = match ? parseLstart(match[2]!) : undefined;
      if (match && started !== undefined) starts.set(Number(match[1]), started);
    }
  } catch {
    // Can't ask: nothing is known, and nothing is concluded.
  }
  return starts;
}

/** Async version of `processStarts` so periodic watch ticks never block the Host event loop. */
async function processStartsAsync(pids: number[]): Promise<Map<number, number>> {
  const starts = new Map<number, number>();
  if (pids.length === 0 || process.platform === "win32") return starts;
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], {
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      encoding: "utf8",
      timeout: 3000,
    });
    for (const line of (stdout ?? "").split("\n")) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      const started = match ? parseLstart(match[2]!) : undefined;
      if (match && started !== undefined) starts.set(Number(match[1]), started);
    }
  } catch {
    // Can't ask: nothing is known, and nothing is concluded.
  }
  return starts;
}

/** The two readings of one start may differ by a rounding; a reused pid starts long after the process it replaces. */
const START_SLACK_MS = 2000;
/**
 * How long one look at a pid's start serves without the pid being seen alive: one `ps` answers every scan of a
 * watch tick, and a holder seen on every tick is asked about once.
 */
const ASKED_FOR_MS = 5000;
/** Records whose pid now belongs to another process. That stays so: a start time doesn't come back. */
const reused = new Set<string>();
/** When each record's pid was last asked about (ms). */
const asked = new Map<string, number>();

type Identified = { pid: number; procStart?: string; pidDomain?: string };
const identity = (holder: Identified) => `${holder.pid}\n${holder.procStart}`;

/**
 * Leaves out the holders whose pid the system has since given to another
 * process: the record's start time is not that process's. A record without a
 * start time, or with one in a form this doesn't know, counts as before (the
 * pid exists): better a session shown as held than one written by two.
 */
function sameProcesses<T extends Identified>(holders: T[], fresh = false): T[] {
  const now = Date.now();
  const unchecked: T[] = [];
  for (const holder of holders) {
    if (holder.procStart === undefined || reused.has(identity(holder))) continue;
    if (inAnotherPidDomain(holder)) noteUnknown(`holder in pid domain ${JSON.stringify(holder.pidDomain!.slice(0, 20))}, not compared with this system's processes`);
    else if (parseLstart(holder.procStart) === undefined) noteUnknown("holder procStart in a form not known");
    else if (fresh || now - (asked.get(identity(holder)) ?? 0) > ASKED_FOR_MS) unchecked.push(holder);
    // Seen alive again within the window: still the process that was asked about. Outside Windows (not asked
    // there) a pid is handed out again only after the system has gone through the others, far longer than the
    // window. Only a gap in looking makes the start worth asking again.
    else asked.set(identity(holder), now);
  }
  if (unchecked.length > 0) {
    if (reused.size > 4096) reused.clear();
    if (asked.size > 4096) asked.clear();
    const starts = processStarts(unchecked.map((holder) => holder.pid));
    for (const holder of unchecked) {
      const started = starts.get(holder.pid);
      // (No answer for it, a `ps` that can't run: it counts as the same process, and isn't asked again at once.)
      asked.set(identity(holder), now);
      if (started !== undefined && Math.abs(started - parseLstart(holder.procStart!)!) > START_SLACK_MS) {
        reused.add(identity(holder));
        asked.delete(identity(holder));
      }
    }
  }
  return holders.filter((holder) => !reused.has(identity(holder)));
}

async function sameProcessesAsync<T extends Identified>(holders: T[], fresh = false): Promise<T[]> {
  const now = Date.now();
  const unchecked: T[] = [];
  for (const holder of holders) {
    if (holder.procStart === undefined || reused.has(identity(holder))) continue;
    if (inAnotherPidDomain(holder)) noteUnknown(`holder in pid domain ${JSON.stringify(holder.pidDomain!.slice(0, 20))}, not compared with this system's processes`);
    else if (parseLstart(holder.procStart) === undefined) noteUnknown("holder procStart in a form not known");
    else if (fresh || now - (asked.get(identity(holder)) ?? 0) > ASKED_FOR_MS) unchecked.push(holder);
    // Seen alive again within the window: still the process that was asked about. Outside Windows (not asked
    // there) a pid is handed out again only after the system has gone through the others, far longer than the
    // window. Only a gap in looking makes the start worth asking again.
    else asked.set(identity(holder), now);
  }
  if (unchecked.length > 0) {
    if (reused.size > 4096) reused.clear();
    if (asked.size > 4096) asked.clear();
    const starts = await processStartsAsync(unchecked.map((holder) => holder.pid));
    for (const holder of unchecked) {
      const started = starts.get(holder.pid);
      asked.set(identity(holder), now);
      if (started !== undefined && Math.abs(started - parseLstart(holder.procStart!)!) > START_SLACK_MS) {
        reused.add(identity(holder));
        asked.delete(identity(holder));
      }
    }
  }
  return holders.filter((holder) => !reused.has(identity(holder)));
}

function readHolder(dir: string, name: string): (SessionHolder & { sessionId: string }) | undefined {
  try {
    const path = join(dir, name);
    const entry = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const pid = typeof entry.pid === "number" ? entry.pid : Number(name.slice(0, -5));
    if (typeof entry.sessionId !== "string" || !entry.sessionId) return undefined;
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    const status = text(entry.status);
    if (status !== undefined && !KNOWN_STATUS.has(status)) noteUnknown(`holder status ${JSON.stringify(status.slice(0, 40))}`);
    if (entry.status !== undefined && status === undefined) noteUnknown("holder status that is not a string");
    const said = [entry.statusUpdatedAt, entry.updatedAt].find((value): value is number => typeof value === "number" && Number.isFinite(value));
    return {
      sessionId: entry.sessionId,
      pid,
      entrypoint: text(entry.entrypoint),
      status,
      statusAt: status === undefined ? undefined : said ?? statSync(path).mtimeMs,
      procStart: text(entry.procStart),
      pidDomain: text(entry.pidDomain),
    };
  } catch {
    // Being written, or left behind by a crash: not a holder.
    return undefined;
  }
}

/**
 * Whether `holder` is, right now, a Claude of this system with `sessionId`
 * open: its record read again and its process asked about again, nothing
 * remembered. For before it is sent a signal: a record outlives a crashed
 * Claude, the system gives the pid to something else, and a Claude that went
 * on to another session (`/clear`) keeps its pid.
 */
export function holdsSession(configDir: string, sessionId: string, holder: SessionHolder): boolean {
  if (inAnotherPidDomain(holder)) return false;
  const now = readHolder(join(configDir, "sessions"), `${holder.pid}.json`);
  if (now) {
    if (now.sessionId !== sessionId || now.procStart !== holder.procStart || inAnotherPidDomain(now)) return false;
  } else if (holder.procStart !== undefined) {
    // The record it was read from is gone: that Claude closed the session or exited.
    return false;
  }
  // Without a start time (an older Claude's record) there is nothing to compare: as it always was, the signal itself finds a process that is gone.
  if (holder.procStart === undefined) return true;
  return alive(holder.pid) && sameProcesses([holder], true).length > 0;
}

/** Running Claude processes grouped by session id (single directory scan per watch tick). */
export function allSessionHolders(configDir: string): Map<string, SessionHolder[]> {
  const dir = join(configDir, "sessions");
  const bySession = new Map<string, SessionHolder[]>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return bySession;
  }
  const found: (SessionHolder & { sessionId: string })[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const holder = readHolder(dir, name);
    if (holder && alive(holder.pid)) found.push(holder);
  }
  for (const { sessionId, ...holder } of sameProcesses(found)) {
    let list = bySession.get(sessionId);
    if (!list) bySession.set(sessionId, (list = []));
    list.push(holder);
  }
  return bySession;
}

/** Async version of `allSessionHolders` for periodic watch ticks (never blocks event loop on `/bin/ps`). */
export async function allSessionHoldersAsync(configDir: string): Promise<Map<string, SessionHolder[]>> {
  const dir = join(configDir, "sessions");
  const bySession = new Map<string, SessionHolder[]>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return bySession;
  }
  const found: (SessionHolder & { sessionId: string })[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const holder = readHolder(dir, name);
    if (holder && alive(holder.pid)) found.push(holder);
  }
  for (const { sessionId, ...holder } of await sameProcessesAsync(found)) {
    let list = bySession.get(sessionId);
    if (!list) bySession.set(sessionId, (list = []));
    list.push(holder);
  }
  return bySession;
}

/** Running Claude processes that have `sessionId` open. */
export function sessionHolders(configDir: string, sessionId: string): SessionHolder[] {
  return allSessionHolders(configDir).get(sessionId) ?? [];
}

/** Non-blocking version of `sessionHolders`. */
export async function sessionHoldersAsync(configDir: string, sessionId: string): Promise<SessionHolder[]> {
  return (await allSessionHoldersAsync(configDir)).get(sessionId) ?? [];
}

/** True when `pid` was started (directly or not) by `ancestor`. */
export async function descendsFrom(pid: number, ancestor: number): Promise<boolean> {
  if (process.platform === "win32") return descendsFromOnWindows(pid, ancestor);
  let current = pid;
  for (let hops = 0; hops < 8 && current > 1; hops++) {
    if (current === ancestor) return true;
    try {
      const { stdout } = await execFileAsync("/bin/ps", ["-o", "ppid=", "-p", String(current)], { timeout: 3000 });
      current = Number(stdout.trim());
      if (!Number.isInteger(current)) return false;
    } catch {
      return false;
    }
  }
  return current === ancestor;
}

/** Windows has no /bin/ps: one CIM query gives every process's parent, walked here. */
async function descendsFromOnWindows(pid: number, ancestor: number): Promise<boolean> {
  let parents: Map<number, number>;
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    parents = parseParents(stdout);
  } catch {
    return false;
  }
  let current = pid;
  for (let hops = 0; hops < 8 && current > 0; hops++) {
    if (current === ancestor) return true;
    const parent = parents.get(current);
    if (parent === undefined || parent === current) return false;
    current = parent;
  }
  return current === ancestor;
}

/** "pid ppid" lines. */
export function parseParents(listing: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of listing.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
}
