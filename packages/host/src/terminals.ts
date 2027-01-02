import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import { SerializeAddon } from "@xterm/addon-serialize";
// CommonJS bundle: only a default export under ESM.
import xtermHeadless from "@xterm/headless";
import { createRequire } from "node:module";
import type { IPty } from "node-pty";
import { RpcError, type TerminalInfo } from "@linkshell/wire";
import type { HostStore, TerminalRecord } from "./store.js";
import { TerminalState, preloadTerminalState } from "./terminal-state.js";
import { trackPid } from "./children.js";
import { resolveDefaultShell } from "./shell-env.js";

// Loaded on the first terminal, not at startup: nothing native beyond Node itself may sit on the host's startup
// path, where a slow first load of a native library (macOS verifying it) delayed the whole host.
let ptyModule: typeof import("node-pty") | undefined;
const loadPty = () => (ptyModule ??= createRequire(import.meta.url)("node-pty") as typeof import("node-pty"));

/**
 * Default UTF-8 locale when the host environment omitted one. On minimal Linux
 * containers `en_US.UTF-8` is frequently not generated, whereas `C.UTF-8` is.
 */
export function defaultTerminalLocale(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === "linux") {
    if (env.LANG || env.LC_ALL) return env.LANG;
    return "C.UTF-8";
  }
  return env.LANG ?? "en_US.UTF-8";
}

// Plain shells on the host, kept open while devices come and go: any command,
// like an SSH session that survives the phone locking.
//
// Each terminal is mirrored by a headless emulator. A device that (re)opens a
// terminal gets a snapshot of the mirror's screen and scrollback rather than
// the raw byte log: shells redraw their prompt on every resize with cursor
// moves meant for the width of the moment, so replaying the bytes at another
// width stacks up stale prompts. A device that only briefly dropped off still
// catches up from the byte log, which is cheaper and exact for it.

const { Terminal: ScreenMirror } = xtermHeadless;

/** Screen history kept per terminal for redraws. */
const BUFFER_BYTES = 1024 * 1024;
/** Hard memory ceiling if async xterm parsing lags behind a burst (never evicts parsed chunks before this). */
const MAX_UNPARSED_BUFFER_BYTES = 4 * BUFFER_BYTES;
/** Scrollback kept by the mirror, and sent to a device opening the terminal. */
const SCROLLBACK = 2000;
/** Scrollback saved, so an ended terminal can still be read. */
const SAVED_SCROLLBACK = 1000;
const SAVE_EVERY_MS = 3000;
/** Output is sent in slices at most this often, so a flood of small writes isn't a flood of messages. */
const FLUSH_MS = 8;
const FLUSH_BYTES = 64 * 1024;
/** SQLite frame writes are coalesced into one transaction per 80ms (or size cap) instead of per PTY chunk. */
const FRAME_FLUSH_MS = 80;
const FRAME_FLUSH_MAX = 128;
const FRAME_FLUSH_BYTES = 256 * 1024;
const MAX_TERMINALS = 24;
/**
 * Per-subscriber backpressure: a connection whose transport has queued this much stops receiving live
 * output (well below the gateway's 4 MB 1013 limit) and is caught up from history once it drains. The
 * PTY itself is never paused, so one slow viewer can't stall the command for everyone else.
 */
const SUBSCRIBER_HIGH_WATER = 1024 * 1024;
const SUBSCRIBER_LOW_WATER = 256 * 1024;
const SUBSCRIBER_DRAIN_POLL_MS = 25;
/**
 * PTY master flow-control watermarks against async headless mirror parsing:
 * pauses the PTY well below MAX_UNPARSED_BUFFER_BYTES so floods (`yes`, `cat`)
 * apply kernel tty backpressure instead of ballooning memory or dropping mirror history.
 */
const PTY_HIGH_WATER_BYTES = 1024 * 1024;
const PTY_LOW_WATER_BYTES = 256 * 1024;
/** Full terminal reset, written before a snapshot when a lagging subscriber fell out of the history. */
const RESYNC_PREFIX = "\x1bc";

interface Chunk {
  seq: number;
  data: string;
  /** The recording frame this chunk was written as. */
  frame: number;
}

interface PendingFrame {
  frame: number;
  cols: number;
  rows: number;
  data: string;
}

export type OutputListener = (seq: number, data: string, geometry?: { frame: number; cols: number; rows: number }) => void;

export interface TerminalAttachOptions {
  /** Bytes the subscriber's transport has queued; above the high-water mark it is caught up later instead. */
  bufferedAmount?: () => number;
}

interface Subscriber {
  bufferedAmount?: () => number;
  /** The last seq this subscriber has been given (live, replayed or by resync). */
  deliveredSeq: number;
  lagging: boolean;
}

class Terminal {
  readonly id = randomUUID();
  readonly createdAt = Date.now();
  /** Output since the last save. */
  dirty = false;
  activeAt = Date.now();
  exitCode: number | null | undefined;
  title: string;
  private readonly chunks: Chunk[] = [];
  private bytes = 0;
  private seq = 0;
  private frame = 0;
  private closed = false;
  private pending = "";
  private flushTimer?: ReturnType<typeof setTimeout>;
  private readonly pendingFrames: PendingFrame[] = [];
  private pendingFrameBytes = 0;
  private frameFlushTimer?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Map<OutputListener, Subscriber>();
  private drainTimer?: ReturnType<typeof setInterval>;
  private readonly mirror: InstanceType<typeof ScreenMirror>;
  private readonly serializer = new SerializeAddon();
  /** The last chunk the mirror has parsed (it parses asynchronously). */
  private parsedSeq = 0;
  private unparsedMirrorBytes = 0;
  private ptyPaused = false;
  /** The `seq` at the latest resize; clients behind this must receive a reset snapshot. */
  private resizeSeq = 0;
  private state?: TerminalState;
  private stateSnapshot?: { frame: number; cols: number; rows: number; data: string };

  constructor(
    private readonly pty: IPty,
    readonly cwd: string,
    private readonly shell: string,
    public cols: number,
    public rows: number,
    readonly command: string | undefined,
    private readonly changed: (terminal: Terminal) => void,
    private readonly store?: HostStore,
    /** The session it was opened for: it belongs to that session and goes with it. */
    readonly sessionId?: string,
  ) {
    this.title = basename(shell);
    try { this.state = new TerminalState(cols, rows); }
    catch (error) { console.warn("Terminal snapshot mirror unavailable:", error instanceof Error ? error.message : error); }
    this.recordFrame("");
    this.mirror = new ScreenMirror({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    // The addon's types are written against the browser's terminal; it only uses what the headless one has too.
    this.mirror.loadAddon(this.serializer as unknown as Parameters<InstanceType<typeof ScreenMirror>["loadAddon"]>[0]);
    pty.onData((data) => this.onData(data));
    pty.onExit(({ exitCode }) => {
      if (this.closed) return;
      this.flush();
      this.flushFrames();
      this.exitCode = exitCode;
      this.changed(this);
    });
  }

  info(): TerminalInfo {
    return {
      id: this.id,
      title: this.title,
      cwd: this.cwd,
      cols: this.cols,
      rows: this.rows,
      createdAt: this.createdAt,
      activeAt: this.activeAt,
      command: this.command,
      exitCode: this.exitCode,
      sessionId: this.sessionId,
    };
  }

  /**
   * The screen as it is now: the mirror's parsed state, then any output it
   * hasn't parsed yet, so the result is exact up to `seq`.
   */
  private snapshot(scrollback = SCROLLBACK): string {
    const unparsed = this.chunks.filter((chunk) => chunk.seq > this.parsedSeq).map((chunk) => chunk.data);
    return this.serializer.serialize({ scrollback }) + unparsed.join("");
  }

  record(): TerminalRecord {
    this.flush();
    this.flushFrames();
    const buffer = this.snapshot(SAVED_SCROLLBACK);
    return {
      id: this.id,
      cwd: this.cwd,
      title: this.title,
      command: this.command,
      cols: this.cols,
      rows: this.rows,
      createdAt: this.createdAt,
      activeAt: this.activeAt,
      exitCode: this.exitCode ?? null,
      ended: !this.running,
      buffer,
      sessionId: this.sessionId,
    };
  }

  captureState(): { frame: number; cols: number; rows: number; data: string } | undefined {
    this.flush();
    this.flushFrames();
    if (!this.state) return undefined;
    if (this.stateSnapshot?.frame === this.frame) return this.stateSnapshot;
    try {
      return this.stateSnapshot = { frame: this.frame, cols: this.cols, rows: this.rows, data: this.state.snapshot() };
    } catch {
      // An unsupported state must use exact recordings, never a damaged screen.
      return undefined;
    }
  }

  get running(): boolean {
    return !this.closed && this.exitCode === undefined;
  }

  /** Re-reads the foreground process; reports whether the title changed. */
  refreshTitle(): boolean {
    if (!this.running) return false;
    let process = this.shell;
    try {
      process = this.pty.process || this.shell;
    } catch {
      // The pty is going away.
    }
    const title = basename(process);
    if (title === this.title) return false;
    this.title = title;
    return true;
  }

  attach(listener: OutputListener, fromSeq?: number, options?: TerminalAttachOptions): { replay: string; reset: boolean; seq: number } {
    this.flush();
    this.flushFrames();
    this.listeners.set(listener, { bufferedAmount: options?.bufferedAmount, deliveredSeq: this.seq, lagging: false });
    const first = this.chunks[0]?.seq ?? this.seq + 1;
    // Everything after fromSeq is still here and no resize happened in between: send just that.
    if (fromSeq !== undefined && fromSeq <= this.seq && fromSeq >= first - 1 && fromSeq >= this.resizeSeq) {
      return { replay: this.chunks.filter((chunk) => chunk.seq > fromSeq).map((chunk) => chunk.data).join(""), reset: false, seq: this.seq };
    }
    return { replay: this.snapshot(), reset: true, seq: this.seq };
  }

  detach(listener: OutputListener): void {
    this.listeners.delete(listener);
  }

  write(data: string): void {
    if (!this.running) throw RpcError.app("not_ready", "这个终端已经退出");
    this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    if (!this.running || (cols === this.cols && rows === this.rows)) return;
    this.flush();
    this.cols = cols;
    this.rows = rows;
    this.resizeSeq = this.seq;
    this.recordFrame("");
    this.pty.resize(cols, rows);
    // Keep xterm-headless resize ordered after any queued async writes so pre-resize chunks
    // are parsed at the geometry they were produced for.
    if (this.parsedSeq >= this.seq) {
      this.mirror.resize(cols, rows);
    } else {
      this.mirror.write("", () => {
        if (!this.closed) this.mirror.resize(cols, rows);
      });
    }
    try { this.state?.resize(cols, rows); }
    catch { this.state?.dispose(); this.state = undefined; this.stateSnapshot = undefined; }
  }

  private readonly closeHooks = new Set<() => void>();

  onClose(hook: () => void): void {
    if (this.closed) {
      hook();
      return;
    }
    this.closeHooks.add(hook);
  }

  close(discardFrames = false): void {
    this.stopDrainTimer();
    if (!this.closed && !discardFrames) {
      this.flush();
      this.flushFrames();
    } else {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
      clearTimeout(this.frameFlushTimer);
      this.frameFlushTimer = undefined;
      this.pendingFrames.length = 0;
      this.pendingFrameBytes = 0;
    }
    const wasRunning = this.running;
    this.closed = true;
    this.ptyPaused = false;
    this.unparsedMirrorBytes = 0;
    for (const hook of this.closeHooks) {
      try { hook(); } catch {}
    }
    this.closeHooks.clear();
    this.listeners.clear();
    this.mirror.dispose();
    this.state?.dispose(); this.state = undefined; this.stateSnapshot = undefined;
    if (wasRunning) {
      try {
        this.pty.kill(process.platform === "win32" ? undefined : "SIGHUP");
      } catch {
        // Already gone.
      }
    }
  }

  private onData(data: string): void {
    if (this.closed) return;
    this.activeAt = Date.now();
    this.dirty = true;
    this.pending += data;
    if (this.pending.length >= FLUSH_BYTES) this.flush();
    else this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  private flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.pending) return;
    let pending = this.pending;
    this.pending = "";
    while (pending) {
      let end = Math.min(FLUSH_BYTES, pending.length);
      // Splitting a surrogate pair would corrupt a character at the native boundary.
      if (end < pending.length && /[\uD800-\uDBFF]/.test(pending[end - 1]!)) end--;
      const data = pending.slice(0, end);
      pending = pending.slice(end);
      this.recordFrame(data);
      const chunk: Chunk = { seq: ++this.seq, data, frame: this.frame };
      this.chunks.push(chunk);
      try { this.state?.write(chunk.data); }
      catch (error) {
        console.warn("Terminal snapshot mirror unavailable:", error instanceof Error ? error.message : error);
        this.state?.dispose(); this.state = undefined; this.stateSnapshot = undefined;
      }
      const chunkLen = chunk.data.length;
      this.unparsedMirrorBytes += chunkLen;
      if (
        !this.ptyPaused &&
        this.unparsedMirrorBytes >= PTY_HIGH_WATER_BYTES &&
        this.running &&
        typeof this.pty.pause === "function"
      ) {
        try {
          this.pty.pause();
          this.ptyPaused = true;
        } catch {
          // PTY may already be closing.
        }
      }
      this.mirror.write(chunk.data, () => {
        this.unparsedMirrorBytes = Math.max(0, this.unparsedMirrorBytes - chunkLen);
        this.parsedSeq = chunk.seq;
        this.trimChunks();
        if (
          this.ptyPaused &&
          this.unparsedMirrorBytes <= PTY_LOW_WATER_BYTES
        ) {
          this.ptyPaused = false;
          if (!this.closed && typeof this.pty.resume === "function") {
            try {
              this.pty.resume();
            } catch {
              // PTY may have exited while draining.
            }
          }
        }
      });
      this.bytes += chunkLen;
      this.trimChunks();
      for (const [listener, sub] of this.listeners) this.deliverLive(listener, sub, chunk);
    }
  }

  private backedUp(sub: Subscriber, limit: number): boolean {
    try {
      return (sub.bufferedAmount?.() ?? 0) > limit;
    } catch {
      return false;
    }
  }

  /** One chunk to one subscriber; a backed-up one is left to catch up from history instead. */
  private deliverLive(listener: OutputListener, sub: Subscriber, chunk: Chunk): void {
    if (sub.lagging) return;
    if (this.backedUp(sub, SUBSCRIBER_HIGH_WATER)) {
      sub.lagging = true;
      this.startDrainTimer();
      return;
    }
    sub.deliveredSeq = chunk.seq;
    listener(chunk.seq, chunk.data, { frame: chunk.frame, cols: this.cols, rows: this.rows });
  }

  /** Sends a drained subscriber what it missed: from history when it is all there, else a reset snapshot. */
  private catchUp(listener: OutputListener, sub: Subscriber): void {
    if (sub.deliveredSeq >= this.seq) {
      sub.lagging = false;
      return;
    }
    const first = this.chunks[0]?.seq;
    // Replaying bytes produced for another width garbles the screen; so does a hole in them.
    const contiguous = first !== undefined && first <= sub.deliveredSeq + 1 && sub.deliveredSeq >= this.resizeSeq;
    if (!contiguous) {
      sub.deliveredSeq = this.seq;
      sub.lagging = false;
      listener(this.seq, RESYNC_PREFIX + this.snapshot(), { frame: this.frame, cols: this.cols, rows: this.rows });
      return;
    }
    for (const chunk of this.chunks) {
      if (chunk.seq <= sub.deliveredSeq) continue;
      sub.deliveredSeq = chunk.seq;
      listener(chunk.seq, chunk.data, { frame: chunk.frame, cols: this.cols, rows: this.rows });
      // Still a slow link: keep the rest for the next drain.
      if (sub.deliveredSeq < this.seq && this.backedUp(sub, SUBSCRIBER_HIGH_WATER)) return;
    }
    sub.lagging = false;
  }

  private startDrainTimer(): void {
    if (this.drainTimer || this.closed) return;
    this.drainTimer = setInterval(() => {
      if (this.closed) {
        this.stopDrainTimer();
        return;
      }
      let waiting = false;
      for (const [listener, sub] of this.listeners) {
        if (!sub.lagging) continue;
        if (!this.backedUp(sub, SUBSCRIBER_LOW_WATER)) {
          try {
            this.catchUp(listener, sub);
          } catch {
            // A failing listener must not stop the others from catching up.
            sub.lagging = false;
          }
        }
        if (sub.lagging) waiting = true;
      }
      if (!waiting) this.stopDrainTimer();
    }, SUBSCRIBER_DRAIN_POLL_MS);
    this.drainTimer.unref?.();
  }

  private stopDrainTimer(): void {
    if (!this.drainTimer) return;
    clearInterval(this.drainTimer);
    this.drainTimer = undefined;
  }

  /** Never evict chunks the async mirror hasn't parsed yet (up to a hard ceiling) so snapshot() has no gap. */
  private trimChunks(): void {
    while (this.bytes > BUFFER_BYTES && this.chunks.length > 1 && this.chunks[0]!.seq <= this.parsedSeq) {
      this.bytes -= this.chunks.shift()!.data.length;
    }
    while (this.bytes > MAX_UNPARSED_BUFFER_BYTES && this.chunks.length > 1) {
      this.bytes -= this.chunks.shift()!.data.length;
    }
  }

  flushFrames(): void {
    clearTimeout(this.frameFlushTimer);
    this.frameFlushTimer = undefined;
    if (this.pendingFrames.length === 0) return;
    const batch = this.pendingFrames.splice(0);
    this.pendingFrameBytes = 0;
    this.store?.appendTerminalFrames(this.id, batch);
  }

  private recordFrame(data: string): void {
    const nextFrame = ++this.frame;
    if (!this.store) return;
    this.pendingFrames.push({ frame: nextFrame, cols: this.cols, rows: this.rows, data });
    this.pendingFrameBytes += data.length;
    if (this.pendingFrames.length >= FRAME_FLUSH_MAX || this.pendingFrameBytes >= FRAME_FLUSH_BYTES) {
      this.flushFrames();
    } else if (!this.frameFlushTimer) {
      this.frameFlushTimer = setTimeout(() => this.flushFrames(), FRAME_FLUSH_MS);
      this.frameFlushTimer.unref();
    }
  }
}

export type TerminalChangeListener = (terminal: TerminalInfo, closed?: boolean) => void;

function recordInfo(record: TerminalRecord, interrupted: boolean): TerminalInfo {
  return {
    id: record.id,
    title: record.title,
    cwd: record.cwd,
    cols: record.cols,
    rows: record.rows,
    createdAt: record.createdAt,
    activeAt: record.activeAt,
    command: record.command,
    exitCode: record.exitCode,
    interrupted: interrupted || undefined,
    sessionId: record.sessionId,
  };
}

/**
 * Live shells plus the history of ended ones. Everything is saved, so after
 * a shell exits (or the host restarts) its output can still be read, and it
 * can be run again.
 */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  /** Ended terminals, as saved. */
  private readonly history = new Map<string, { record: TerminalRecord; interrupted: boolean }>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly changeListeners = new Set<TerminalChangeListener>();
  private stopped = false;
  private readonly snapshots = new Map<string, { terminalId: string; data: string; expires: number }>();

  /** @param env The user's login-shell environment. */
  constructor(
    private readonly env?: NodeJS.ProcessEnv,
    private readonly store?: HostStore,
  ) {
    preloadTerminalState();
    for (const record of store?.listTerminals() ?? []) {
      // A session's terminal is a working shell, not a record to keep: once the host stopped
      // under it, it is gone (the session opens a fresh one in its directory).
      if (record.sessionId) { store?.deleteTerminal(record.id); continue; }
      // Still marked live: the host stopped while it ran.
      const interrupted = !record.ended;
      if (interrupted) store?.saveTerminal({ ...record, ended: true });
      this.history.set(record.id, { record: { ...record, ended: true }, interrupted });
    }
    this.timer = setInterval(() => {
      for (const [key, value] of this.snapshots) if (value.expires < Date.now()) this.snapshots.delete(key);
      for (const terminal of this.terminals.values()) {
        // The foreground process ("vim", "npm") is the most useful name for a terminal.
        if (terminal.refreshTitle()) this.emit(terminal.info());
        // Always flush dirty snapshots even after >60s idle or laptop sleep (`save` clears `dirty`).
        if (terminal.dirty) this.save(terminal);
      }
    }, SAVE_EVERY_MS);
    this.timer.unref();
  }

  onChange(listener: TerminalChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emit(terminal: TerminalInfo, closed?: boolean): void {
    for (const listener of this.changeListeners) listener(terminal, closed);
  }

  private save(terminal: Terminal): void {
    if (this.stopped) return;
    terminal.dirty = false;
    this.store?.saveTerminal(terminal.record());
    const snapshot = terminal.captureState();
    if (snapshot) this.store?.saveTerminalSnapshot(terminal.id, snapshot);
  }

  list(): TerminalInfo[] {
    return [
      ...[...this.terminals.values()].map((terminal) => terminal.info()),
      ...[...this.history.values()].map(({ record, interrupted }) => recordInfo(record, interrupted)),
    ].sort((a, b) => b.activeAt - a.activeAt);
  }

  create(options: { cwd?: string; command?: string; cols: number; rows: number; sessionId?: string; launch?: { command: string; args: string[]; env?: Record<string, string> } }): TerminalInfo {
    if (this.terminals.size >= MAX_TERMINALS) throw RpcError.app("busy", `最多同时运行 ${MAX_TERMINALS} 个终端`);
    const cwd = options.cwd ?? homedir();
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw RpcError.app("invalid_params", `找不到文件夹：${cwd}`);
    const base = this.env ?? process.env;
    const shell = options.launch?.command ?? resolveDefaultShell(base);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
    Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "LinkShell" });
    const locale = defaultTerminalLocale(env);
    if (locale !== undefined) env.LANG = locale;
    // Let Claude Code use its DECSTBM renderer, which scrolls the transcript
    // with scroll regions (SU/SD) instead of repainting whole rows. The phone's
    // ghostty core animates those region scrolls with a short ease, so a
    // captured TUI scrolls as smoothly as the local shell's scrollback. Claude
    // still gates it on synchronized-output support, which the phone's ghostty
    // reports, and ignores it on the alternate screen's own terms; a program
    // that doesn't know the variable is unaffected. `??=` so a user's own
    // setting wins.
    env.CLAUDE_CODE_DECSTBM ??= "1";
    Object.assign(env, options.launch?.env);
    const args = options.launch?.args ?? (process.platform === "win32" ? ["-NoLogo", "-NoProfile"] : ["-l"]);
    const pty = loadPty().spawn(shell, args, {
      name: "xterm-256color",
      cols: options.cols,
      rows: options.rows,
      cwd,
      env,
      // The bundled ConPTY has deterministic teardown; the OS variant forks an
      // AttachConsole probe that fails for hidden hosts and leaves shells alive.
      ...(process.platform === "win32" ? { useConptyDll: true } : {}),
    });
    // A pty's shell leads its own session. When a crashed host's end of the pty
    // closes, the kernel hangs the shell up and the shell hangs up its jobs;
    // recorded for a shell that survives that. Jobs the user put out of reach
    // (`nohup`, `disown`) run in groups of their own and are left alone.
    pty.onExit(trackPid(pty.pid, "terminal", shell, args, true));
    const command = options.command?.trim() || undefined;
    const terminal = new Terminal(pty, cwd, shell, options.cols, options.rows, command, (t) => {
      // Closed (or the host stopping): it's gone; its shell exiting is no news.
      if (this.stopped || !this.terminals.has(t.id)) return;
      // A session's shell that exits (`exit`, ⌃D) is closed with it: the session's tab goes.
      if (!t.running && t.sessionId) {
        this.close(t.id);
        return;
      }
      // Ended: keep it as history.
      if (!t.running) {
        this.save(t);
        this.terminals.delete(t.id);
        this.history.set(t.id, { record: t.record(), interrupted: false });
        // Its screen now lives in the record.
        t.close();
      }
      this.emit(t.info());
    }, this.store, options.sessionId);
    this.terminals.set(terminal.id, terminal);
    // Typed into the shell (not `-c`), so the shell stays for whatever comes next.
    // Once the shell has drawn its prompt: typed any earlier, the tty echoes the
    // command above the prompt and it shows twice.
    if (command) {
      let typed = false;
      let delayTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        typed = true;
        first.dispose();
        clearTimeout(delayTimer);
        clearTimeout(fallback);
      };
      const type = () => {
        if (typed || !terminal.running) {
          cleanup();
          return;
        }
        cleanup();
        try {
          pty.write(`${command}\r`);
        } catch {
          // PTY may have exited between check and write.
        }
      };
      // A little after the first output, so a prompt drawn in pieces is complete.
      const first = pty.onData(() => {
        if (typed || delayTimer) return;
        delayTimer = setTimeout(type, 60);
        delayTimer.unref?.();
      });
      const fallback = setTimeout(type, 3000);
      fallback.unref?.();
      terminal.onClose(cleanup);
    }
    // Persist lightweight metadata immediately without blocking creation on empty xterm/WASM snapshot serialization.
    this.store?.saveTerminal({
      id: terminal.id,
      cwd: terminal.cwd,
      title: terminal.title,
      command: terminal.command,
      cols: terminal.cols,
      rows: terminal.rows,
      createdAt: terminal.createdAt,
      activeAt: terminal.activeAt,
      exitCode: null,
      ended: false,
      buffer: "",
      sessionId: terminal.sessionId,
    });
    const info = terminal.info();
    this.emit(info);
    return info;
  }

  attach(
    id: string,
    listener: OutputListener,
    fromSeq?: number,
    replayFormat?: "frames-v1",
    fromFrame?: number,
    snapshot = false,
    options?: TerminalAttachOptions,
  ) {
    const attached = this.attachScreen(id, listener, fromSeq, options);
    if (snapshot && attached.reset) {
      const state = this.terminals.has(id) ? this.terminals.get(id)!.captureState() : this.savedState(id);
      if (state) {
        const snapshotId = randomUUID();
        // Keep immutable transfers briefly, bounded across all devices. A
        // second attach cannot change a first client's half-received snapshot.
        let bytes = state.data.length * 2;
        for (const [key, value] of this.snapshots) {
          if (value.expires < Date.now()) this.snapshots.delete(key);
          else bytes += value.data.length * 2;
        }
        while (bytes > 256 * 1024 * 1024 && this.snapshots.size) {
          const oldest = this.snapshots.keys().next().value!;
          bytes -= this.snapshots.get(oldest)!.data.length * 2; this.snapshots.delete(oldest);
        }
        this.snapshots.set(snapshotId, { terminalId: id, data: state.data, expires: Date.now() + 120_000 });
        return { ...attached, replay: "", state: { snapshotId, length: state.data.length, frame: state.frame, cols: state.cols, rows: state.rows } };
      }
    }
    const throughFrame = replayFormat ? this.store?.lastTerminalFrame(id) ?? 0 : 0;
    if (!throughFrame) return attached;
    const afterFrame = fromFrame !== undefined && fromFrame >= 0 && fromFrame <= throughFrame ? fromFrame : 0;
    return { ...attached, replay: "", reset: afterFrame === 0, recording: { afterFrame, throughFrame } };
  }

  private savedState(id: string) {
    if (!this.history.has(id)) return undefined;
    const saved = this.store?.terminalSnapshot(id);
    const record = this.history.get(id)!.record;
    const latest = this.store?.lastTerminalFrame(id) ?? 0;
    if (saved?.frame === latest) return saved;
    if (!latest) return undefined;
    let state: TerminalState | undefined;
    try {
      state = new TerminalState(saved?.cols ?? record.cols, saved?.rows ?? record.rows);
      if (saved) state.write(saved.data);
      let after = saved?.frame ?? 0;
      // Older recordings are compacted once on the host; subsequent opens use
      // the checkpoint, without moving the old journal over the network.
      while (after < latest) {
        const frames = this.store!.terminalFrames(id, after, latest);
        if (!frames.length) throw new Error("终端检查点后的记录不完整");
        for (const frame of frames) { state.resize(frame.cols, frame.rows); state.write(frame.data); after = frame.frame; }
      }
      const updated = { frame: latest, cols: state.cols, rows: state.rows, data: state.snapshot() };
      this.store?.saveTerminalSnapshot(id, updated);
      return updated;
    } catch { return undefined; }
    finally { state?.dispose(); }
  }

  state(id: string, snapshotId: string, offset: number) {
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot || snapshot.terminalId !== id || snapshot.expires < Date.now()) throw RpcError.app("not_found", "终端恢复状态已过期，请重试");
    if (offset > snapshot.data.length) throw RpcError.app("invalid_params", "终端恢复位置无效");
    snapshot.expires = Date.now() + 120_000;
    let end = Math.min(snapshot.data.length, offset + 256 * 1024);
    if (end < snapshot.data.length && /[\uD800-\uDBFF]/.test(snapshot.data[end - 1]!)) end--;
    return { data: snapshot.data.slice(offset, end), nextOffset: end, done: end === snapshot.data.length };
  }

  replay(id: string, afterFrame: number, throughFrame: number) {
    const live = this.terminals.get(id);
    if (!live && !this.history.has(id)) throw RpcError.app("not_found", "终端不存在");
    live?.flushFrames();
    const latest = this.store?.lastTerminalFrame(id) ?? 0;
    if (throughFrame > latest || afterFrame > throughFrame) throw RpcError.app("invalid_params", "终端回放范围无效");
    const frames = this.store?.terminalFrames(id, afterFrame, throughFrame) ?? [];
    const nextFrame = frames.at(-1)?.frame ?? afterFrame;
    return { frames, nextFrame, done: nextFrame >= throughFrame };
  }

  private attachScreen(id: string, listener: OutputListener, fromSeq?: number, options?: TerminalAttachOptions) {
    const live = this.terminals.get(id);
    if (live) return { terminal: live.info(), ...live.attach(listener, fromSeq, options) };
    const ended = this.history.get(id);
    if (!ended) throw RpcError.app("not_found", "找不到这个终端");
    return { terminal: recordInfo(ended.record, ended.interrupted), replay: ended.record.buffer, reset: true, seq: 0 };
  }

  detach(id: string, listener: OutputListener): void {
    this.terminals.get(id)?.detach(listener);
  }

  input(id: string, data: string): void {
    this.live(id).write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const terminal = this.terminals.get(id);
    if (!terminal) return;
    const before = `${terminal.cols}x${terminal.rows}`;
    terminal.resize(cols, rows);
    if (`${terminal.cols}x${terminal.rows}` !== before) this.emit(terminal.info());
  }

  /** Ends a live terminal and forgets it, or deletes an ended one from history. */
  close(id: string): void {
    const terminal = this.terminals.get(id);
    const ended = this.history.get(id);
    if (!terminal && !ended) throw RpcError.app("not_found", "找不到这个终端");
    const info = terminal ? terminal.info() : recordInfo(ended!.record, ended!.interrupted);
    terminal?.close(true);
    this.terminals.delete(id);
    this.history.delete(id);
    this.store?.deleteTerminal(id);
    for (const [key, value] of this.snapshots) if (value.terminalId === id) this.snapshots.delete(key);
    this.emit(info, true);
  }

  /** Closes every terminal opened for a session (the session was archived or deleted). */
  closeForSession(sessionId: string): void {
    const ids = [
      ...[...this.terminals.values()].filter((terminal) => terminal.sessionId === sessionId).map((terminal) => terminal.id),
      ...[...this.history.values()].filter(({ record }) => record.sessionId === sessionId).map(({ record }) => record.id),
    ];
    for (const id of ids) this.close(id);
  }

  stop(): void {
    clearInterval(this.timer);
    // Saved as still running: next start lists them as interrupted.
    for (const terminal of this.terminals.values()) {
      terminal.flushFrames();
      this.save(terminal);
    }
    this.stopped = true;
    for (const terminal of this.terminals.values()) terminal.close(true);
    this.terminals.clear();
    this.snapshots.clear();
  }

  private live(id: string): Terminal {
    const terminal = this.terminals.get(id);
    if (terminal) return terminal;
    if (this.history.has(id)) throw RpcError.app("not_ready", "这个终端已经结束");
    throw RpcError.app("not_found", "找不到这个终端");
  }
}
