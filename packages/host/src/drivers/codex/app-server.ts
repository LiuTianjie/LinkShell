import type { ChildProcess } from "node:child_process";
import { trackChild } from "../../children.js";
import { spawnAgent as spawn, probeAgent as execFileAsync, stopAgent } from "../../process.js";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import WebSocket from "ws";
import { ABANDON, RpcPeer, type RpcId } from "@linkshell/wire";
import {
  compareCodexVersions,
  macAppCodexCandidates,
  windowsDesktopCodexCandidates,
  windowsStoreCodexCandidates,
} from "./installation.js";


// Notifications LinkShell never renders; opting out keeps the socket quiet.
const OPT_OUT_NOTIFICATIONS = [
  "account/rateLimits/updated",
  "app/list/updated",
  "fs/changed",
  "mcpServer/startupStatus/updated",
  "rawResponse/completed",
  "rawResponseItem/completed",
  "remoteControl/status/changed",
];

export interface CodexConnectionOptions {
  /** Unix socket path; must stay under the ~104-byte sun_path limit. */
  socketPath: string;
  clientVersion: string;
  onNotification: (method: string, params: unknown) => void;
  /** Server → client requests (approvals). Return ABANDON to leave one to other clients. */
  onRequest: (method: string, params: unknown, id: RpcId) => unknown;
  /** Called when the app-server process or its socket goes away unexpectedly. */
  onDown: (reason: string) => void;
}

export interface CodexAppServerOptions extends CodexConnectionOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  log: (message: string) => void;
  /** Called when the Unix control socket drops while the self-hosted app-server child is still alive. */
  onDisconnected?: (reason: string) => void;
  /** Called once the Unix control socket reconnects and re-initializes against the same running child. */
  onReconnected?: () => void;
  /** Backoff schedule (ms) for Unix socket reconnect attempts while child is alive; defaults to 5 attempts (200ms–4s). */
  reconnectBackoffsMs?: readonly number[];
}

const DEFAULT_RECONNECT_BACKOFFS_MS = [200, 400, 800, 1600, 4000] as const;

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Where Codex's own background server listens: the one a plain `codex` in a
 * terminal starts and talks to (`codex app-server daemon`), unless it is run
 * with `--no-daemon` or with configuration overrides.
 */
export function sharedServerSocket(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME || join(homedir(), ".codex"), "app-server-control", "app-server-control.sock");
}

/** A client connection to an app-server socket. The socket speaks WebSocket; permessage-deflate must be off or the upgrade is reset. */
async function openConnection(
  options: CodexConnectionOptions,
  closing: () => boolean,
  onClose?: (socket: WebSocket, reason: string) => void,
): Promise<{ socket: WebSocket; peer: RpcPeer }> {
  if (closing()) throw new Error("codex app-server closing");
  const socket = new WebSocket(`ws+unix://${options.socketPath}:/`, { perMessageDeflate: false, handshakeTimeout: 10_000 });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  if (closing()) {
    socket.close();
    throw new Error("codex app-server closing");
  }
  const peer = new RpcPeer({
    send: (text) => socket.send(text),
    onNotification: (method, params) => options.onNotification(method, params),
    onRequest: (method, params, id) => options.onRequest(method, params, id) ?? ABANDON,
    requestTimeoutMs: 60_000,
  });
  socket.on("message", (data) => peer.receive(data.toString()));
  let ready = false;
  socket.on("close", () => {
    peer.close("codex app-server connection closed");
    if (ready && !closing()) {
      if (onClose) onClose(socket, "codex app-server connection closed");
      else options.onDown("codex app-server connection closed");
    }
  });
  // A failure after the handshake arrives as "close" too; this only keeps it from being thrown.
  socket.on("error", () => {});
  try {
    await peer.request("initialize", {
      clientInfo: { name: "linkshell", title: "LinkShell", version: options.clientVersion },
      // experimentalApi: plan mode (`collaborationMode`) and the questions Codex asks (`item/tool/requestUserInput`) need it.
      capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: OPT_OUT_NOTIFICATIONS },
    });
  } catch (error) {
    socket.close();
    throw error;
  }
  if (closing()) {
    peer.close("stopping");
    socket.close();
    throw new Error("codex app-server closing");
  }
  peer.notify("initialized", {});
  ready = true;
  return { socket, peer };
}

export async function detectCodex(command = "codex", env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(command, ["--version"], { env, timeout: 10_000 });
    return stdout.trim().replace(/^codex-cli\s+/, "") || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keep the detected command for every subsequent call, including restarts and auth.
 * When no explicit command is configured, probes PATH alongside bundled desktop installs
 * (including Microsoft Store WindowsApps) and selects the newest runnable version,
 * preferring PATH on version ties.
 */
export async function findCodex(
  command?: string,
  env: NodeJS.ProcessEnv = process.env,
  extraCandidates?: readonly string[],
): Promise<{ command: string; version: string } | undefined> {
  if (command !== undefined) {
    const version = await detectCodex(command, env);
    return version ? { command, version } : undefined;
  }
  const bundled = extraCandidates !== undefined
    ? [...extraCandidates]
    : process.platform === "win32"
      ? [...windowsDesktopCodexCandidates(env), ...(await windowsStoreCodexCandidates(env))]
      : process.platform === "darwin"
        ? macAppCodexCandidates(env.HOME)
        : [];
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const candidate of ["codex", ...bundled]) {
    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }
  const probed = await Promise.all(
    candidates.map(async (candidate, index) => {
      const version = await detectCodex(candidate, env);
      return version ? { command: candidate, version, index } : undefined;
    }),
  );
  const working = probed.filter((entry): entry is { command: string; version: string; index: number } => Boolean(entry));
  if (working.length === 0) return undefined;
  working.sort((a, b) => compareCodexVersions(b.version, a.version) || a.index - b.index);
  const best = working[0]!;
  return { command: best.command, version: best.version };
}

/**
 * Features of the installed Codex that LinkShell turns on when they exist:
 * asking the user questions outside plan mode (the phone and the TUI can both
 * answer them). A Codex that doesn't have a feature — or has retired it —
 * refuses to start when asked to enable it, so only what it lists is asked for.
 */
const WANTED_FEATURES = ["default_mode_request_user_input"];

/** The `--enable` arguments for the wanted features this Codex knows and hasn't removed. */
export async function featureArgs(command = "codex", env?: NodeJS.ProcessEnv): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(command, ["features", "list"], { env, timeout: 10_000 });
    return enableArgs(stdout);
  } catch {
    return [];
  }
}

/** From `codex features list` (name, stage, on or off per line). */
export function enableArgs(listing: string): string[] {
  const stages = new Map(
    listing.split("\n").flatMap((line): [string, string][] => {
      const match = /^(\S+)\s+(.*?)\s+(true|false)\s*$/.exec(line.trim());
      return match ? [[match[1]!, match[2]!.trim()]] : [];
    }),
  );
  return WANTED_FEATURES.filter((name) => stages.has(name) && stages.get(name) !== "removed").flatMap((name) => ["--enable", name]);
}

/**
 * What Codex said when its app-server exited: colours removed, and the error line
 * first. Codex puts warnings (an unknown config key, say) ahead of the one that
 * explains the exit, and its log lines carry ANSI colours a phone shows as boxes.
 */
export function exitReason(stderr: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = stderr.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
  const lines = plain.split("\n").map((line) => line.trim()).filter(Boolean);
  const lastMatch = (re: RegExp) => { for (let i = lines.length - 1; i >= 0; i--) if (re.test(lines[i]!)) return lines[i]; return undefined; };
  const error = lastMatch(/^error\b/i) ?? lastMatch(/\bERROR\b/);
  return (error ?? lines[lines.length - 1] ?? "").slice(0, 500);
}

/** The processes whose command line is an app-server listening on `socketPath`, from `ps`. */
async function appServersOn(socketPath: string): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-axww", "-o", "pid=,command="], { timeout: 5000 });
    const listen = `--listen unix://${socketPath}`;
    return stdout.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match) return [];
      const [, pid, command] = match;
      // The path is this host's own run directory: nothing else is started with it.
      return / app-server\b/.test(command!) && (command!.endsWith(listen) || command!.includes(`${listen} `)) ? [Number(pid)] : [];
    });
  } catch {
    return [];
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Stops an app-server an earlier host left behind on this host's socket (one
 * killed outright, so it never stopped its child). Codex keeps a control socket
 * per listen path; while the old server holds it, every new one exits with
 * "control socket is already in use" and Codex stays unavailable.
 */
async function stopOrphan(socketPath: string, log: (message: string) => void): Promise<void> {
  const pids = (await appServersOn(socketPath)).filter((pid) => pid !== process.pid);
  for (const pid of pids) {
    log(`[codex] stopping an app-server left from an earlier run (pid ${pid})`);
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      continue;
    }
    const deadline = Date.now() + 3000;
    while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    if (alive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}

/**
 * Owns one `codex app-server --listen unix://…` process and a client connection
 * to it. The same socket is what `codex --remote` attaches the desktop TUI to,
 * so the TUI and LinkShell are peers on the same threads.
 */
export class CodexAppServer {
  private child?: ChildProcess;
  private socket?: WebSocket;
  private peer?: RpcPeer;
  private stopping = false;
  private downEmitted = false;
  private reconnecting?: Promise<void>;
  private reconnectAbort?: AbortController;

  constructor(private readonly options: CodexAppServerOptions) {}

  get socketPath(): string {
    return this.options.socketPath;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get isConnected(): boolean {
    return Boolean(this.peer && !this.peer.isClosed);
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.downEmitted = false;
    this.reconnecting = undefined;
    this.reconnectAbort?.abort();
    this.reconnectAbort = undefined;
    if (process.platform !== "win32") {
      await stopOrphan(this.options.socketPath, this.options.log);
      if (this.stopping) throw new Error("codex app-server stopped before spawn");
      if (existsSync(this.options.socketPath)) rmSync(this.options.socketPath, { force: true });
    }
    const command = this.options.command ?? "codex";
    const args = ["app-server", ...(await featureArgs(this.options.command, this.options.env)), "--listen", process.platform === "win32" ? "stdio://" : `unix://${this.options.socketPath}`];
    if (this.stopping) throw new Error("codex app-server stopped before spawn");
    const grouped = process.platform !== "win32";
    const child = spawn(
      command,
      args,
      { env: this.options.env, detached: grouped, windowsHide: true, stdio: [process.platform === "win32" ? "pipe" : "ignore", "pipe", "pipe"] },
    );
    trackChild(child, "codex app-server", command, args, grouped);
    if (this.stopping) {
      await stopAgent(child, { group: grouped });
      throw new Error("codex app-server stopped during spawn");
    }
    this.child = child;
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    if (process.platform !== "win32") child.stdout?.on("data", () => {});
    const exited = new Promise<never>((_, reject) => {
      child.once("exit", (code, signal) => {
        const said = exitReason(stderrTail);
        const reason = `codex app-server exited (${signal ?? code})${said ? `: ${said}` : ""}`;
        if (this.child === child) {
          this.peer?.close(reason);
          this.peer = undefined;
          this.socket = undefined;
          this.reconnectAbort?.abort();
          this.emitDown(reason);
        }
        reject(new Error(reason));
      });
      child.once("error", (error) => reject(error));
    });
    exited.catch(() => {});
    await Promise.race([process.platform === "win32" ? this.connectStdio(child) : this.connectWhenReady(child), exited]);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.reconnectAbort?.abort();
    this.reconnectAbort = undefined;
    this.peer?.close("stopping");
    this.socket?.close();
    this.peer = undefined;
    this.socket = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) await stopAgent(child, { group: process.platform !== "win32" });
    if (process.platform !== "win32") rmSync(this.options.socketPath, { force: true });
  }

  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (!this.peer) return Promise.reject(new Error("codex app-server is not connected"));
    return this.peer.request<T>(method, params, timeoutMs);
  }

  private isProcessAlive(child: ChildProcess | undefined): boolean {
    if (!child || this.child !== child) return false;
    if (child.exitCode !== null || child.signalCode !== null || child.killed) return false;
    return child.pid !== undefined ? alive(child.pid) : true;
  }

  private emitDown(reason: string): void {
    if (this.stopping || this.downEmitted) return;
    this.downEmitted = true;
    this.reconnectAbort?.abort();
    this.options.onDown(reason);
  }

  private handleSocketClose(child: ChildProcess, socket: WebSocket, reason: string): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.peer = undefined;
    if (this.stopping || this.downEmitted) return;
    if (process.platform === "win32" || !this.isProcessAlive(child)) {
      this.emitDown(reason);
      return;
    }
    this.options.log(`[codex] app-server socket closed while pid ${child.pid} is still alive; reconnecting`);
    this.options.onDisconnected?.(reason);
    if (!this.reconnecting) {
      this.reconnecting = this.reconnectSocket(child, reason).finally(() => {
        this.reconnecting = undefined;
      });
    }
  }

  private async reconnectSocket(child: ChildProcess, reason: string): Promise<void> {
    const backoffs = this.options.reconnectBackoffsMs ?? DEFAULT_RECONNECT_BACKOFFS_MS;
    const controller = new AbortController();
    this.reconnectAbort = controller;
    const onChildExit = () => controller.abort();
    child.once("exit", onChildExit);
    let lastError: unknown;
    try {
      for (const delayMs of backoffs) {
        if (this.stopping || this.downEmitted || !this.isProcessAlive(child)) return;
        const waited = await abortableDelay(delayMs, controller.signal);
        if (!waited || this.stopping || this.downEmitted || !this.isProcessAlive(child)) return;
        try {
          await this.connect(child);
          if (this.stopping || this.downEmitted || !this.isProcessAlive(child)) return;
          this.options.log(`[codex] reconnected to running app-server (pid ${child.pid})`);
          this.options.onReconnected?.();
          return;
        } catch (error) {
          lastError = error;
          if (this.stopping || this.downEmitted || !this.isProcessAlive(child)) return;
        }
      }
      if (!this.stopping && !this.downEmitted) {
        const detail = lastError instanceof Error ? lastError.message : reason;
        this.emitDown(`codex app-server reconnect failed after ${backoffs.length} attempts: ${detail}`);
      }
    } finally {
      child.off("exit", onChildExit);
      if (this.reconnectAbort === controller) this.reconnectAbort = undefined;
    }
  }

  private async connectStdio(child: ChildProcess): Promise<void> {
    const peer = new RpcPeer({
      send: text => {
        // App-server's JSONL transport omits the JSON-RPC version field.
        const message = JSON.parse(text) as Record<string, unknown>;
        delete message.jsonrpc;
        child.stdin!.write(`${JSON.stringify(message)}\n`);
      },
      onNotification: this.options.onNotification,
      onRequest: (method, params, id) => this.options.onRequest(method, params, id) ?? ABANDON,
      requestTimeoutMs: 60_000,
    });
    this.peer = peer;
    child.stdin!.on("error", error => peer.close(error.message));
    createInterface({ input: child.stdout! }).on("line", line => peer.receive(line));
    await peer.request("initialize", {
      clientInfo: { name: "linkshell", title: "LinkShell", version: this.options.clientVersion },
      capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: OPT_OUT_NOTIFICATIONS },
    }, 15_000);
    peer.notify("initialized", {});
  }

  private async connectWhenReady(child: ChildProcess): Promise<void> {
    const deadline = Date.now() + 15_000;
    let lastError: unknown;
    const isStale = () => this.stopping || this.child !== child || child.exitCode !== null || child.killed;
    while (Date.now() < deadline) {
      if (isStale()) throw new Error("codex app-server stopped before accepting connections");
      if (existsSync(this.options.socketPath)) {
        try {
          await this.connect(child);
          return;
        } catch (error) {
          if (isStale()) throw error;
          lastError = error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(
      `codex app-server did not accept connections: ${lastError instanceof Error ? lastError.message : "timeout"}`,
    );
  }

  private async connect(child: ChildProcess): Promise<void> {
    const isStale = () => this.stopping || this.child !== child || child.exitCode !== null || child.killed;
    const { socket, peer } = await openConnection(
      this.options,
      isStale,
      (closedSocket, reason) => this.handleSocketClose(child, closedSocket, reason),
    );
    if (isStale()) {
      peer.close("stopping");
      socket.close();
      throw new Error("codex app-server stopped during connect");
    }
    this.socket = socket;
    this.peer = peer;
  }
}

/**
 * A client connection to Codex's own background server, which this host
 * neither starts nor stops. A thread that lives there (opened by a plain
 * `codex`) can't be loaded anywhere else, but any number of clients can be on
 * it there: joining it is how the phone and that terminal share a thread.
 */
export class CodexSharedServer {
  private socket?: WebSocket;
  private peer?: RpcPeer;
  private connecting?: Promise<boolean>;
  private closing = false;

  constructor(private readonly options: CodexConnectionOptions) {}

  /** Connects if that server is running; false when it isn't (it is never started from here). */
  connect(): Promise<boolean> {
    if (this.peer) return Promise.resolve(true);
    if (!existsSync(this.options.socketPath)) return Promise.resolve(false);
    this.closing = false;
    this.connecting ??= openConnection({ ...this.options, onDown: (reason) => this.dropped(reason) }, () => this.closing)
      .then(({ socket, peer }) => {
        if (this.closing) {
          peer.close("stopping");
          socket.close();
          return false;
        }
        this.socket = socket;
        this.peer = peer;
        return true;
      })
      .catch(() => false)
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (!this.peer) return Promise.reject(new Error("Codex's background server is not connected"));
    return this.peer.request<T>(method, params, timeoutMs);
  }

  close(): void {
    this.closing = true;
    this.peer?.close("stopping");
    this.socket?.close();
    this.peer = undefined;
    this.socket = undefined;
  }

  private dropped(reason: string): void {
    this.peer = undefined;
    this.socket = undefined;
    this.options.onDown(reason);
  }
}
