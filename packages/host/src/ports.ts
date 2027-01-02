import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { DIRECT_CHUNK, RpcError, type PortInfo } from "@linkshell/wire";
import type { DirectPeer } from "./direct.js";

// Previews of the host's local servers. `listPorts` finds what's listening
// (and what looks like a dev server); `ProxyStreams` carries TCP streams to
// those ports over a device's encrypted channel, like `ssh -L`.

const run = promisify(execFile);

interface Listener {
  port: number;
  pid?: number;
  process: string;
}

/** `lsof -F` output: `p<pid>`, `c<command>`, then an `n<address>` per socket. */
function parseLsof(output: string): Listener[] {
  const found: Listener[] = [];
  let pid: number | undefined;
  let command = "";
  for (const line of output.split("\n")) {
    const value = line.slice(1);
    if (line.startsWith("p")) pid = Number(value);
    else if (line.startsWith("c")) command = value;
    else if (line.startsWith("n")) {
      const port = Number(/:(\d+)$/.exec(value)?.[1]);
      if (port) found.push({ port, pid, process: command });
    }
  }
  return found;
}

/** `ss -ltnpH`: `LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=1234,fd=20))`. */
function parseSs(output: string): Listener[] {
  const found: Listener[] = [];
  for (const line of output.split("\n")) {
    const columns = line.trim().split(/\s+/);
    const port = Number(/:(\d+)$/.exec(columns[3] ?? "")?.[1]);
    if (!port) continue;
    const owner = /\("([^"]+)",pid=(\d+)/.exec(line);
    found.push({ port, process: owner?.[1] ?? "", pid: owner ? Number(owner[2]) : undefined });
  }
  return found;
}

/** Parses Linux `/proc/net/tcp` or `/proc/net/tcp6` content for TCP_LISTEN (`0A`) sockets. */
export function parseProcNetTcp(content: string): Array<{ port: number; inode: string }> {
  const found: Array<{ port: number; inode: string }> = [];
  for (const line of content.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 10 || !columns[0]?.endsWith(":")) continue;
    // State 0A is TCP_LISTEN in Linux's /proc/net/tcp{,6}.
    if (columns[3]?.toUpperCase() !== "0A") continue;
    const localAddr = columns[1] ?? "";
    const sep = localAddr.lastIndexOf(":");
    if (sep < 0) continue;
    const port = Number.parseInt(localAddr.slice(sep + 1), 16);
    const inode = columns[9] ?? "";
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !inode || inode === "0") continue;
    found.push({ port, inode });
  }
  return found;
}

/** Resolves listening TCP sockets from `/proc/net/tcp{,6}` and `/proc/<pid>/fd` when `ss` is unavailable (e.g. Alpine). */
export async function procNetListeners(procRoot = "/proc"): Promise<Listener[]> {
  const [tcp4, tcp6] = await Promise.all([
    readFile(join(procRoot, "net", "tcp"), "utf8").catch(() => ""),
    readFile(join(procRoot, "net", "tcp6"), "utf8").catch(() => ""),
  ]);
  const entries = [...parseProcNetTcp(tcp4), ...parseProcNetTcp(tcp6)];
  if (entries.length === 0) return [];

  const targetInodes = new Set(entries.map((entry) => entry.inode));
  const owners = new Map<string, { pid: number; process: string }>();
  const procEntries = await readdir(procRoot).catch(() => []);
  for (const name of procEntries) {
    if (owners.size >= targetInodes.size) break;
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const fdDir = join(procRoot, name, "fd");
    const fds = await readdir(fdDir).catch(() => []);
    if (fds.length === 0) continue;
    let comm: string | undefined;
    for (const fd of fds) {
      const link = await readlink(join(fdDir, fd)).catch(() => "");
      const match = /^socket:\[(\d+)\]$/.exec(link);
      const inode = match?.[1];
      if (!inode || !targetInodes.has(inode) || owners.has(inode)) continue;
      if (comm === undefined) {
        comm = (await readFile(join(procRoot, name, "comm"), "utf8").catch(() => "")).trim();
      }
      owners.set(inode, { pid, process: comm });
      if (owners.size >= targetInodes.size) break;
    }
  }

  return entries.map(({ port, inode }) => {
    const owner = owners.get(inode);
    return { port, pid: owner?.pid, process: owner?.process ?? "" };
  });
}

async function listeners(): Promise<Listener[]> {
  if (process.platform === "win32") {
    const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); ConvertTo-Json -InputObject @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $owner = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($owner) { @{ port=$_.LocalPort; pid=$_.OwningProcess; process=$owner.ProcessName } } }) -Compress"], { windowsHide: true, timeout: 10_000 }).catch(() => ({ stdout: "[]" }));
    try { return JSON.parse(stdout) as Listener[]; } catch { return []; }
  }
  if (process.platform === "darwin") {
    const { stdout } = await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"], { timeout: 5000, maxBuffer: 4_000_000 }).catch(
      (error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }),
    );
    return parseLsof(stdout);
  }
  if (process.platform === "linux") {
    try {
      const { stdout } = await run("ss", ["-ltnpH"], { timeout: 5000 });
      return parseSs(stdout);
    } catch {
      // Alpine and minimal containers omit iproute2 (`ss`); read /proc/net/tcp{,6} directly.
      return procNetListeners();
    }
  }
  return [];
}

async function workingDirectories(pids: number[]): Promise<Map<number, string>> {
  const cwd = new Map<number, string>();
  if (!pids.length) return cwd;
  if (process.platform === "darwin") {
    const { stdout } = await run("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], { timeout: 5000 }).catch(
      (error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }),
    );
    let pid: number | undefined;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && pid !== undefined) cwd.set(pid, line.slice(1));
    }
  } else if (process.platform === "linux") {
    await Promise.all(pids.map(async (pid) => cwd.set(pid, await readlink(`/proc/${pid}/cwd`).catch(() => ""))));
  }
  return cwd;
}

const CONNECT_TIMEOUT_MS = 5000;
const RPC_HIGH_WATER = 2 * 1024 * 1024;
const RPC_LOW_WATER = 1024 * 1024;
const RPC_DRAIN_POLL_MS = 25;

/** Connects to a port on this machine's loopback, IPv4 first, bounded by `timeoutMs`. */
function connectLoopback(port: number, timeoutMs = CONNECT_TIMEOUT_MS): Promise<Socket> {
  const deadline = Date.now() + timeoutMs;
  const attempt = (host: string) =>
    new Promise<Socket>((resolve, reject) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        reject(new Error(`connect ${host}:${port} timed out after ${timeoutMs}ms`));
        return;
      }
      const socket = connect({ host, port });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`connect ${host}:${port} timed out after ${timeoutMs}ms`));
      }, remaining);
      timer.unref();
      socket.once("connect", () => {
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners("error");
        resolve(socket);
      });
      socket.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      });
    });
  return attempt("127.0.0.1").catch((error) => {
    if (Date.now() >= deadline) throw error;
    return attempt("::1");
  });
}

/** Whether the port answers HTTP, and the page's <title> if it serves HTML. */
async function probeHttp(port: number, timeoutMs = 1200): Promise<{ http: boolean; title?: string }> {
  let socket: Socket | undefined;
  try {
    socket = await connectLoopback(port, Math.min(timeoutMs, CONNECT_TIMEOUT_MS));
    const open = socket;
    return await new Promise((resolve) => {
      let head = "";
      const done = () => {
        open.destroy();
        const http = head.startsWith("HTTP/");
        const html = /content-type:\s*text\/html/i.test(head);
        const title = html ? /<title[^>]*>([^<]{1,200})<\/title>/i.exec(head)?.[1]?.trim() : undefined;
        resolve({ http, title: title || undefined });
      };
      const timer = setTimeout(done, timeoutMs);
      open.on("data", (chunk) => {
        head += chunk.toString("utf8");
        if (head.length > 64_000 || /<\/title>/i.test(head)) {
          clearTimeout(timer);
          done();
        }
      });
      open.on("end", () => {
        clearTimeout(timer);
        done();
      });
      open.on("error", () => {
        clearTimeout(timer);
        done();
      });
      open.write(`GET / HTTP/1.1\r\nHost: localhost:${port}\r\nAccept: text/html\r\nConnection: close\r\n\r\n`);
    });
  } catch {
    socket?.destroy();
    return { http: false };
  }
}

/**
 * The host's web servers worth previewing: ones that answer HTTP and were
 * started from a directory (system services run from `/`), minus this host's
 * own ports. Databases, app helpers and build daemons listen too, but aren't
 * pages.
 */
export async function listPorts(options: { exclude?: number[] } = {}): Promise<PortInfo[]> {
  const exclude = new Set(options.exclude ?? []);
  const seen = new Map<number, Listener>();
  for (const listener of await listeners()) {
    if (exclude.has(listener.port) || listener.pid === process.pid || seen.has(listener.port)) continue;
    seen.set(listener.port, listener);
  }
  const all = [...seen.values()];
  const cwd = await workingDirectories([...new Set(all.flatMap((listener) => (listener.pid ? [listener.pid] : [])))]);
  const candidates = all
    .map((listener) => ({ ...listener, cwd: listener.pid ? cwd.get(listener.pid) : undefined }))
    .filter((listener) => process.platform === "win32" ? /^(node|python[\d.]*|dotnet|java|ruby|php|go|cargo|deno|bun|uvicorn)$/i.test(listener.process) : listener.cwd && listener.cwd !== "/")
    .sort((a, b) => (b.pid ?? 0) - (a.pid ?? 0))
    .slice(0, 80);
  const probed = await Promise.all(candidates.map(async (listener) => ({ ...listener, ...(await probeHttp(listener.port)) })));
  return probed
    .filter((entry) => entry.http)
    .map(({ port, pid, process: name, cwd: dir, http, title }) => ({ port, pid, process: name, cwd: dir, http, title }))
    .sort((a, b) => a.port - b.port);
}

const MAX_STREAMS = 96;
/** Per-stream cap on queued outbound bytes to a slow local server so uploads cannot OOM the host. */
const MAX_LOCAL_WRITE_BYTES = 16 * 1024 * 1024;

/** One device connection's open streams; all end when the connection does. */
export class ProxyStreams {
  private readonly streams = new Map<string, Socket>();
  private readonly cleanups = new Map<string, () => void>();
  private readonly pausedForRpc = new Set<Socket>();
  private rpcDrainTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private readonly send: {
      data: (streamId: string, data: string) => void;
      closed: (streamId: string, error?: string) => void;
      bufferedAmount?: () => number;
    },
    /**
     * The connection's direct channel, when it can have one: streams asked onto it skip the RPC channel.
     * A function when the channel is made only once the device offers one (its WebRTC stack loads then).
     */
    private readonly direct?: DirectPeer | (() => DirectPeer | undefined),
    private readonly connectSocket: (port: number) => Promise<Socket> = (port) => connectLoopback(port),
    private readonly maxLocalWriteBytes = MAX_LOCAL_WRITE_BYTES,
  ) {}

  private pauseForRpcDrain(socket: Socket): void {
    this.pausedForRpc.add(socket);
    if (this.rpcDrainTimer) return;
    this.rpcDrainTimer = setInterval(() => {
      if (this.closed || this.pausedForRpc.size === 0) {
        clearInterval(this.rpcDrainTimer);
        this.rpcDrainTimer = undefined;
        this.pausedForRpc.clear();
        return;
      }
      if ((this.send.bufferedAmount?.() ?? 0) <= RPC_LOW_WATER) {
        clearInterval(this.rpcDrainTimer);
        this.rpcDrainTimer = undefined;
        const paused = [...this.pausedForRpc];
        this.pausedForRpc.clear();
        for (const candidate of paused) {
          if (!candidate.destroyed) candidate.resume();
        }
      }
    }, RPC_DRAIN_POLL_MS);
    this.rpcDrainTimer.unref();
  }

  private unpauseSocket(socket: Socket): void {
    this.pausedForRpc.delete(socket);
    if (this.pausedForRpc.size === 0 && this.rpcDrainTimer) {
      clearInterval(this.rpcDrainTimer);
      this.rpcDrainTimer = undefined;
    }
  }

  /** Opens a stream to `port`. `channel` is its number on the direct channel when it goes there. */
  async open(port: number, wantDirect = false): Promise<{ streamId: string; channel?: number }> {
    if (this.closed) throw RpcError.app("not_ready", "这个预览连接已关闭");
    if (this.streams.size >= MAX_STREAMS) throw RpcError.app("busy", "打开的预览连接太多了，请先关掉一些");
    let socket: Socket;
    try {
      socket = await this.connectSocket(port);
    } catch (error) {
      throw RpcError.app("not_found", `端口 ${port} 上没有服务在监听`, { cause: String(error) });
    }
    if (this.closed) {
      socket.destroy();
      throw RpcError.app("not_ready", "这个预览连接已关闭");
    }
    const streamId = randomUUID();
    this.streams.set(streamId, socket);
    socket.setNoDelay(true);
    let failure: string | undefined;
    socket.on("error", (error) => (failure = error.message));
    const peer = typeof this.direct === "function" ? this.direct() : this.direct;
    const direct = wantDirect && peer?.open ? peer : undefined;
    if (!direct) {
      socket.on("data", (chunk) => {
        if (this.closed) return;
        this.send.data(streamId, chunk.toString("base64"));
        if ((this.send.bufferedAmount?.() ?? 0) > RPC_HIGH_WATER && !socket.isPaused()) {
          socket.pause();
          this.pauseForRpcDrain(socket);
        }
      });
      socket.on("close", () => {
        this.unpauseSocket(socket);
        if (this.streams.delete(streamId) && !this.closed) this.send.closed(streamId, failure);
      });
      return { streamId };
    }
    let unwatchDrain: (() => void) | undefined;
    let detached = false;
    const detachDirect = () => {
      if (detached) return;
      detached = true;
      unwatchDrain?.();
      unwatchDrain = undefined;
      direct.detach(channel);
    };
    const channel = direct.attach({
      data: (bytes) => {
        if (socket.destroyed) return;
        if (socket.writableLength + bytes.byteLength > this.maxLocalWriteBytes) {
          failure = "本地服务接收过慢，预览连接已关闭";
          socket.destroy(new Error(failure));
          return;
        }
        socket.write(bytes);
      },
      close: (lost) => {
        detachDirect();
        this.cleanups.delete(streamId);
        this.streams.delete(streamId);
        if (lost) socket.destroy();
        else {
          socket.end();
          setTimeout(() => socket.destroy(), 5000).unref();
        }
      },
    });
    this.cleanups.set(streamId, detachDirect);
    socket.on("data", (chunk: Buffer) => {
      for (let offset = 0; offset < chunk.length; offset += DIRECT_CHUNK) {
        if (!direct.send({ type: "data", stream: channel, data: chunk.subarray(offset, offset + DIRECT_CHUNK) })) {
          socket.destroy();
          return;
        }
      }
      // The device isn't keeping up: stop reading the server until it has. (For the
      // screen that reaches the viewer server, which then skips frames instead of queueing them.)
      if (direct.backedUp && !socket.isPaused()) {
        socket.pause();
        unwatchDrain?.();
        unwatchDrain = direct.whenDrained(() => {
          unwatchDrain = undefined;
          if (!socket.destroyed && socket.isPaused()) socket.resume();
        });
      }
    });
    socket.on("close", () => {
      detachDirect();
      this.cleanups.delete(streamId);
      if (!this.streams.delete(streamId)) return;
      direct.send({ type: "close", stream: channel, error: failure });
    });
    return { streamId, channel };
  }

  write(streamId: string, data: string): void {
    const socket = this.streams.get(streamId);
    if (!socket || socket.destroyed) throw RpcError.app("not_found", "这个预览连接已关闭");
    const chunk = Buffer.from(data, "base64");
    if (socket.writableLength + chunk.byteLength > this.maxLocalWriteBytes) {
      socket.destroy(new Error("本地服务接收过慢，预览连接已关闭"));
      throw RpcError.app("busy", "本地服务接收过慢，预览连接已关闭");
    }
    socket.write(chunk);
  }

  /** The device hung up: finish sending, then close. */
  close(streamId: string): void {
    const socket = this.streams.get(streamId);
    const cleanup = this.cleanups.get(streamId);
    this.cleanups.delete(streamId);
    cleanup?.();
    if (!socket) return;
    this.streams.delete(streamId);
    this.unpauseSocket(socket);
    socket.end();
    setTimeout(() => socket.destroy(), 5000).unref();
  }

  closeAll(): void {
    this.closed = true;
    if (this.rpcDrainTimer) {
      clearInterval(this.rpcDrainTimer);
      this.rpcDrainTimer = undefined;
    }
    this.pausedForRpc.clear();
    for (const cleanup of this.cleanups.values()) cleanup();
    this.cleanups.clear();
    for (const socket of this.streams.values()) socket.destroy();
    this.streams.clear();
  }
}
