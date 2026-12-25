import type { ChildProcess } from "node:child_process";
import { spawnAgent as spawn, stopAgent } from "../../process.js";
import { trackChild } from "../../children.js";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { ndJsonStream, type AnyMessage } from "@agentclientprotocol/sdk/experimental/v2";
import WebSocket from "ws";
import { RpcError, RpcPeer, type RpcId } from "@linkshell/wire";
import type { Json } from "../../json.js";

const ACP_PROTOCOL_VERSION = 1;
/** ACP v2 JSON-RPC error code returned when client and agent share no compatible protocol version. */
const ACP_ERR_INCOMPATIBLE_VERSION = -32022;
// A new console window on Windows, not a process group.
const grouped = process.platform !== "win32";
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const supported = (value: unknown) => value !== undefined && value !== null && value !== false;

function extractSupportedVersions(data: unknown): number[] {
  const record = object(data);
  const candidates: unknown[] = [];
  for (const key of ["supportedVersions", "agentVersions", "protocolVersions", "versions"]) {
    const list = record[key];
    if (Array.isArray(list)) candidates.push(...list);
  }
  if (record.protocolVersion !== undefined) candidates.push(record.protocolVersion);
  if (record.version !== undefined) candidates.push(record.version);
  const parsed = candidates
    .map((entry) => (typeof entry === "number" ? entry : typeof entry === "string" && /^\d+$/.test(entry.trim()) ? Number(entry.trim()) : NaN))
    .filter((num) => Number.isInteger(num) && num > 0);
  return [...new Set(parsed)];
}

export class AcpProtocolError extends Error {
  readonly requestedVersion: 1 | 2;
  readonly agentVersions: number[];
  readonly reportedVersion: unknown;

  constructor(version: unknown, requested: 1 | 2 = ACP_PROTOCOL_VERSION, agentVersions?: number[]) {
    const normalized = agentVersions?.length
      ? [...new Set(agentVersions.filter((entry) => Number.isInteger(entry) && entry > 0))]
      : typeof version === "number" && Number.isInteger(version) && version > 0
        ? [version]
        : [];
    const label = normalized.length ? normalized.join(" / ") : String(version ?? "未提供");
    super(`这个 Agent 返回了不兼容的 ACP 协议版本（${label}）；当前启用 ACP ${requested === 2 ? "1 / 2" : "1"}。请修改配置或使用兼容的 Agent 版本。`);
    this.name = "AcpProtocolError";
    this.requestedVersion = requested;
    this.agentVersions = normalized;
    this.reportedVersion = version;
  }
}

/** Both versions normalize their capability names here, never their wire semantics. */
export interface AcpAgentCapabilities {
  sessions?: boolean;
  loadSession?: boolean;
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  mcpCapabilities?: { http?: boolean; sse?: boolean; stdio?: boolean; acp?: boolean };
  sessionCapabilities?: { list?: unknown; resume?: unknown; close?: unknown; fork?: unknown; delete?: unknown; additionalDirectories?: unknown; options?: unknown };
  auth?: { logout?: unknown };
  providers?: unknown;
  nes?: unknown;
  positionEncoding?: string;
  _meta?: Record<string, unknown>;
}
export interface AcpInitializeResult {
  protocolVersion?: number;
  agentCapabilities?: AcpAgentCapabilities;
  agentInfo?: { name?: string; version?: string };
  authMethods?: { id: string; name?: string; description?: string; type?: string; args?: string[]; env?: Record<string, string>; _meta?: Record<string, unknown> | null }[];
  _meta?: Record<string, unknown>;
}
export interface AcpConnectionOptions {
  command: string;
  args: string[];
  transport?: { type: "http" | "websocket"; url: string; headers?: Record<string, string> };
  protocolVersion?: 1 | 2;
  experimental?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  clientVersion: string;
  clientMeta?: Record<string, unknown>;
  onUpdate: (sessionId: string, update: unknown) => void;
  onRequest: (method: string, params: unknown, id: RpcId) => unknown;
  onNotification?: (method: string, params: unknown) => void;
  onCancelRequest?: (id: RpcId) => void;
  onStdoutLine?: (line: string) => void;
  onExit: (reason: string) => void;
}

const MAX_NON_JSON_STDOUT_CHARS = 256 * 1024;
const MAX_JSON_STDOUT_CHARS = 34 * 1024 * 1024;

function filterJsonStdout(
  source: ReadableStream<Uint8Array>,
  onStdoutLine?: (line: string) => void,
): ReadableStream<Uint8Array> {
  const decoder = new StringDecoder("utf8");
  const encoder = new TextEncoder();
  let buffer = "";
  let dropping = false;
  const flushLine = (line: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      controller.enqueue(encoder.encode(`${line}\n`));
    } else {
      onStdoutLine?.(trimmed);
    }
  };
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.write(Buffer.from(chunk));
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
          buffer = buffer.slice(newlineIndex + 1);
          if (dropping) dropping = false;
          else flushLine(line, controller);
          newlineIndex = buffer.indexOf("\n");
        }
        if (dropping) {
          buffer = "";
          return;
        }
        // Cap unbounded newline-less stdout so noisy/broken agents cannot trigger OOM.
        const trimmedStart = buffer.trimStart();
        const looksJson = trimmedStart.length === 0 || trimmedStart.startsWith("{") || trimmedStart.startsWith("[");
        const limit = looksJson ? MAX_JSON_STDOUT_CHARS : MAX_NON_JSON_STDOUT_CHARS;
        if (buffer.length > limit) {
          if (!looksJson) onStdoutLine?.(trimmedStart.slice(0, 4096));
          buffer = "";
          dropping = true;
        }
      },
      flush(controller) {
        buffer += decoder.end();
        if (!dropping && buffer.trim()) {
          flushLine(buffer.replace(/\r$/, ""), controller);
        }
        buffer = "";
        dropping = false;
      },
    }),
  );
}

/** One version-negotiated ACP connection. Native credentials remain owned by the agent. */
export class AcpConnection {
  private child?: ChildProcess;
  private peer?: RpcPeer;
  private reader?: ReadableStreamDefaultReader<AnyMessage>;
  private writer?: WritableStreamDefaultWriter<AnyMessage>;
  private stopping = false;
  private closed = false;
  private stderrTail = "";
  private _effectiveProtocolVersion: 1 | 2 = 1;
  private _isHybridV1 = false;
  private _advertisedClientServices: { fs: boolean; terminal: boolean } = { fs: false, terminal: false };
  initializeResult: AcpInitializeResult = {};
  constructor(private readonly options: AcpConnectionOptions) {}
  get capabilities(): AcpAgentCapabilities { return this.initializeResult.agentCapabilities ?? {}; }
  /** The agent's last stderr lines: its own account of a request that hung or failed. */
  get recentStderr(): string { return this.stderrTail.trim().split("\n").slice(-6).join(" | "); }
  get alive(): boolean { return !!this.peer && !this.closed && !this.peer.isClosed; }
  get protocolVersion(): 1 | 2 { return this._effectiveProtocolVersion; }
  get effectiveProtocolVersion(): 1 | 2 { return this._effectiveProtocolVersion; }
  get isHybridV1(): boolean { return this._isHybridV1; }
  get advertisedClientServices(): { fs: boolean; terminal: boolean } { return { ...this._advertisedClientServices }; }

  async start(): Promise<AcpInitializeResult> {
    this.stopping = false; this.closed = false; this.stderrTail = "";
    this._effectiveProtocolVersion = 1;
    this._isHybridV1 = false;
    this._advertisedClientServices = { fs: false, terminal: false };
    const remote = this.options.transport;
    let stream;
    if (remote) {
      const url = new URL(remote.url);
      if (!(remote.type === "http" ? ["http:", "https:"] : ["ws:", "wss:"]).includes(url.protocol)) throw new Error("ACP 服务地址的协议不匹配");
      stream = remote.type === "http"
        ? createHttpStream(remote.url, { headers: remote.headers, maxMessageBytes: 32 * 1024 * 1024 })
        : createWebSocketStream<AnyMessage>(remote.url, { headers: remote.headers, WebSocket });
    } else {
      // Its own process group, so stopping it (or a later host reaping it) also
      // ends what the agent started, such as the CLI an adapter drives.
      const child = spawn(this.options.command, this.options.args, { env: this.options.env, cwd: this.options.cwd, stdio: ["pipe", "pipe", "pipe"], detached: grouped });
      this.child = child;
      trackChild(child, "agent", this.options.command, this.options.args, grouped);
      // The SDK codec decodes incrementally: JSON lines and UTF-8 characters may
      // both span stdout buffers. The SDK accepts individual ACP messages on this transport.
      // Filter non-JSON stdout banners (e.g. Antigravity's OAuth sign-in URL) before ndJsonStream.
      const filteredStdout = filterJsonStdout(
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
        this.options.onStdoutLine,
      );
      stream = ndJsonStream(Writable.toWeb(child.stdin!), filteredStdout, { maxMessageBytes: 32 * 1024 * 1024 });
      const stderr = new StringDecoder("utf8");
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = stderr.write(chunk);
        this.stderrTail = (this.stderrTail + text).slice(-4000);
        if (this.options.onStdoutLine) {
          for (const line of text.split(/\r?\n/)) {
            if (line.trim()) this.options.onStdoutLine(line.trim());
          }
        }
      });
      child.once("exit", (code, signal) => this.lost(`${this.options.command} exited (${signal ?? code})${this.stderrTail ? `: ${this.stderrTail.trim().split("\n").slice(-3).join(" | ")}` : ""}`));
      child.once("error", (error) => this.lost(error.message));
    }
    this.reader = stream.readable.getReader();
    this.writer = stream.writable.getWriter() as WritableStreamDefaultWriter<AnyMessage>;
    const peer = new RpcPeer({
      send: (text) => { void this.writer!.write(JSON.parse(text) as AnyMessage).catch((error: unknown) => this.lost(String(error))); },
      onNotification: (method, params) => this.notification(method, params),
      onRequest: (method, params, id) => this.options.onRequest(method, params, id),
      requestTimeoutMs: 0,
      cancelMethod: { method: "$/cancel_request", idField: "requestId", inbound: "notify" },
    });
    this.peer = peer;
    void this.read().catch((error: unknown) => this.lost(String(error)));
    const version = this.options.protocolVersion ?? 1;
    const info = { name: "linkshell", title: "LinkShell", version: this.options.clientVersion };
    const auth = { terminal: remote ? false : true };
    const elicitation = { form: {}, url: {} };
    const editor = this.options.experimental !== false ? { nes: { jump: {}, searchAndReplace: {} }, positionEncodings: ["utf-16", "utf-8", "utf-32"] } : {};
    const capabilities = { fs: { readTextFile: true, writeTextFile: true }, terminal: true, auth, elicitation,
      session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
      ...(this.options.experimental !== false ? { subagents: {}, plan: {} } : {}), ...editor,
      _meta: { "subagent-transcript": true, ...this.options.clientMeta } };
    let raw: Json;
    try {
      raw = await peer.request<Json>("initialize", {
        protocolVersion: version,
        clientCapabilities: capabilities, clientInfo: info,
        // Keeping the v1 fields in this first request lets a v1-only agent negotiate
        // down without losing the client's v1 capabilities. Later messages are version-specific.
        ...(version === 2 ? { info, capabilities: { auth: remote ? {} : { terminal: {} }, elicitation, ...editor } } : {}),
      }, 30_000);
    } catch (error) {
      if (error instanceof RpcError && error.code === ACP_ERR_INCOMPATIBLE_VERSION) {
        const agentVersions = extractSupportedVersions(error.data);
        await this.stop();
        throw new AcpProtocolError(agentVersions[0] ?? "不支持", version, agentVersions);
      }
      throw error;
    }
    // Google's Antigravity ACP server (`antigravity-acp-server`) is configured with `protocolVersion: 2`
    // and returns `protocolVersion: 2` while using ACP v1's `agentCapabilities` / `agentInfo` / `authMethods[].id` wire schema.
    const hybridV1 = version === 2 && raw.protocolVersion === 2 && raw.agentCapabilities !== undefined && raw.capabilities === undefined;
    if (raw.protocolVersion !== 1 && !(version === 2 && raw.protocolVersion === 2)) {
      await this.stop(); throw new AcpProtocolError(raw.protocolVersion, version);
    }
    if (raw.protocolVersion === 2 && !hybridV1) {
      this._effectiveProtocolVersion = 2;
      this._isHybridV1 = false;
      // ACP v2 removes client filesystem and terminal execution services; fail closed on inbound calls.
      this._advertisedClientServices = { fs: false, terminal: false };
      const caps = object(raw.capabilities), session = object(caps.session), prompt = object(session.prompt), mcp = object(session.mcp);
      this.initializeResult = {
        protocolVersion: 2, agentInfo: object(raw.info), _meta: object(raw._meta),
        agentCapabilities: {
          sessions: supported(caps.session),
          loadSession: false,
          promptCapabilities: { image: supported(prompt.image), audio: supported(prompt.audio), embeddedContext: supported(prompt.embeddedContext) },
          mcpCapabilities: { http: supported(mcp.http), stdio: supported(mcp.stdio), acp: supported(mcp.acp), sse: false },
          sessionCapabilities: supported(caps.session) ? { list: {}, resume: {}, close: {}, fork: session.fork, delete: session.delete, additionalDirectories: session.additionalDirectories, options: session.options } : {},
          auth: supported(caps.auth) ? object(caps.auth) : undefined, providers: caps.providers, nes: caps.nes, positionEncoding: typeof caps.positionEncoding === "string" ? caps.positionEncoding : undefined, _meta: object(caps._meta),
        },
        authMethods: (Array.isArray(raw.authMethods) ? raw.authMethods : []).map((entry) => { const method = object(entry); return { ...method, id: String(method.methodId), env: Array.isArray(method.env) ? Object.fromEntries(method.env.map((entry) => [object(entry).name, object(entry).value])) : undefined }; }),
      };
    } else {
      this._effectiveProtocolVersion = 1;
      this._isHybridV1 = hybridV1;
      this._advertisedClientServices = { fs: true, terminal: true };
      this.initializeResult = { ...(raw as AcpInitializeResult), protocolVersion: 1 };
    }
    return this.initializeResult;
  }

  private async read(): Promise<void> {
    const reader = this.reader!;
    while (!this.closed) {
      const { value, done } = await reader.read();
      if (done) { this.lost("ACP connection closed"); return; }
      this.peer?.receive(JSON.stringify(value));
    }
  }
  private notification(method: string, params: unknown): void {
    const raw = object(params);
    if (method === "$/cancel_request") {
      if (typeof raw.requestId === "string" || typeof raw.requestId === "number") this.options.onCancelRequest?.(raw.requestId);
      return;
    }
    if (method === "_claude/sdkMessage") {
      const message = object(raw.message), value = message.value;
      if (typeof raw.sessionId === "string" && message.type === "active_goal" && (value === null || typeof object(value).condition === "string")) this.options.onUpdate(raw.sessionId, {
        sessionUpdate: "session_info_update", _meta: { jetbrains: { air: { goal: value === null ? null : { objective: String(object(value).condition).trim(), status: "active", iterations: object(value).iterations, lastReason: object(value).last_reason } } } },
      });
      return;
    }
    if (method === "session/update" && typeof raw.sessionId === "string") this.options.onUpdate(raw.sessionId, raw.update);
    else this.options.onNotification?.(method, params);
  }
  private lost(reason: string): void {
    if (this.closed) return;
    this.closed = true; this.peer?.close(reason);
    if (!this.stopping) this.options.onExit(reason);
  }
  request<T>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (!this.peer) return Promise.reject(new Error("agent is not running"));
    return this.peer.request<T>(method, params, timeoutMs);
  }
  hasPendingRequest(id: RpcId): boolean { return this.peer?.hasPendingRequest(id) ?? false; }
  notify(method: string, params: unknown): void { this.peer?.notify(method, params); }
  async stop(): Promise<void> {
    this.stopping = true; this.closed = true; this.peer?.close("stopping");
    void this.reader?.cancel().catch(() => {});
    void this.writer?.close().catch(() => {});
    const child = this.child; this.child = undefined;
    if (!child || child.exitCode !== null) return;
    await stopAgent(child, { group: grouped });
  }
}
