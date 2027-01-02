import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type ClientRequest } from "node:http";
import type { Socket } from "node:net";
import type { DesktopLocalWsEvent } from "./ipc-contract.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_LOCAL_WS_SOCKETS = 8;
const MAX_MESSAGE_BYTES = 40 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 5_000;

export interface LocalWsEndpoint {
  hostname: string;
  port: number;
  origin: string;
  token: string;
}

interface LocalWsEntry {
  id: string;
  req?: ClientRequest;
  socket?: Socket;
  state: "connecting" | "open" | "closed";
  closeSent: boolean;
  pending: string[];
  pendingBytes: number;
  buffer: Buffer;
  fragmentOpcode: number;
  fragments: Buffer[];
  fragmentBytes: number;
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let headerLength = 2 + 4;
  if (length >= 126 && length < 65_536) headerLength += 2;
  else if (length >= 65_536) headerLength += 8;

  const frame = Buffer.allocUnsafe(headerLength + length);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (length < 126) {
    frame[1] = 0x80 | length;
  } else if (length < 65_536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, offset);
    offset += 2;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), offset);
    offset += 8;
  }

  const mask = randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < length; i++) {
    frame[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

function encodeClosePayload(code?: number, reason?: string): Buffer {
  if (code === undefined) return Buffer.alloc(0);
  const safeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
  const reasonBuf = reason ? Buffer.from(reason, "utf8").subarray(0, 123) : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(2 + reasonBuf.length);
  out.writeUInt16BE(safeCode, 0);
  reasonBuf.copy(out, 2);
  return out;
}

function parseClosePayload(payload: Buffer): { code: number; reason: string } {
  if (payload.length < 2) return { code: 1005, reason: "" };
  const code = payload.readUInt16BE(0);
  const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
  return { code, reason };
}

/**
 * Main-process loopback WebSocket relay for Electron renderer -> local sidecar `/desktop/host`.
 *
 * Uses Node's `http.request` directly to `127.0.0.1:<sidecarPort>` so OS HTTP/HTTPS/PAC proxies
 * (Clash, Surge, Shadowrocket, corporate PAC scripts) can never hijack or stall the local Host RPC
 * WebSocket while `/desktop/*` HTTP/SSE requests succeed.
 */
export class LocalHostWsBridge {
  private readonly sockets = new Map<string, LocalWsEntry>();

  constructor(
    private readonly options: {
      getEndpoint: () => LocalWsEndpoint | undefined;
      sendEvent: (event: DesktopLocalWsEvent) => void;
    },
  ) {}

  open(id: string): void {
    if (typeof id !== "string" || id.length === 0 || id.length > 128) return;
    if (this.sockets.has(id)) {
      this.close(id, 1000, "replaced");
    }
    if (this.sockets.size >= MAX_LOCAL_WS_SOCKETS) {
      this.options.sendEvent({ id, type: "error", message: "本地连接数量已达上限" });
      this.options.sendEvent({ id, type: "close", code: 1013, reason: "连接过多" });
      return;
    }

    const endpoint = this.options.getEndpoint();
    if (!endpoint) {
      this.options.sendEvent({ id, type: "error", message: "桌面工作台尚未就绪" });
      this.options.sendEvent({ id, type: "close", code: 1006, reason: "桌面工作台尚未就绪" });
      return;
    }

    const entry: LocalWsEntry = {
      id,
      state: "connecting",
      closeSent: false,
      pending: [],
      pendingBytes: 0,
      buffer: Buffer.alloc(0),
      fragmentOpcode: 0,
      fragments: [],
      fragmentBytes: 0,
    };
    this.sockets.set(id, entry);

    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");

    const req = httpRequest({
      hostname: endpoint.hostname,
      port: endpoint.port,
      path: `/desktop/host?token=${encodeURIComponent(endpoint.token)}`,
      method: "GET",
      headers: {
        Host: `${endpoint.hostname}:${endpoint.port}`,
        Origin: endpoint.origin,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": wsKey,
        "Sec-WebSocket-Version": "13",
      },
      timeout: HANDSHAKE_TIMEOUT_MS,
    });
    entry.req = req;

    req.on("upgrade", (res, socket, head) => {
      if (entry.state === "closed" || this.sockets.get(id) !== entry) {
        socket.destroy();
        return;
      }
      const accept = typeof res.headers["sec-websocket-accept"] === "string"
        ? res.headers["sec-websocket-accept"].trim()
        : "";
      if (accept !== expectedAccept) {
        socket.destroy();
        this.fail(entry, 1002, "WebSocket 握手校验失败");
        return;
      }

      entry.req = undefined;
      entry.socket = socket;
      entry.state = "open";
      socket.setNoDelay(true);
      socket.setTimeout(0);

      socket.on("data", (chunk: Buffer) => this.onData(entry, chunk));
      socket.on("error", (error: Error) => this.fail(entry, 1006, error.message || "本地连接异常"));
      socket.on("close", () => this.finishClose(entry, 1006, ""));

      this.options.sendEvent({ id, type: "open" });

      const queued = entry.pending.splice(0);
      entry.pendingBytes = 0;
      for (const text of queued) {
        if (entry.state !== "open") break;
        this.writeFrame(entry, 0x01, Buffer.from(text, "utf8"));
      }

      if (head && head.length > 0) {
        this.onData(entry, head);
      }
    });

    req.on("response", (res) => {
      res.resume();
      this.fail(entry, 1006, `HTTP ${res.statusCode ?? 0}`);
    });

    req.on("timeout", () => {
      req.destroy();
      this.fail(entry, 1006, "本地连接握手超时");
    });

    req.on("error", (error: Error) => {
      this.fail(entry, 1006, error.message || "无法连接本地工作台");
    });

    req.end();
  }

  send(id: string, data: string): void {
    const entry = this.sockets.get(id);
    if (!entry || entry.state === "closed" || typeof data !== "string") return;
    const payload = Buffer.from(data, "utf8");
    if (payload.length > MAX_MESSAGE_BYTES) {
      this.fail(entry, 1009, "请求内容过长");
      return;
    }
    if (entry.state === "connecting") {
      if (entry.pendingBytes + payload.length > MAX_MESSAGE_BYTES) {
        this.fail(entry, 1013, "连接繁忙，请重试");
        return;
      }
      entry.pending.push(data);
      entry.pendingBytes += payload.length;
      return;
    }
    this.writeFrame(entry, 0x01, payload);
  }

  close(id: string, code = 1000, reason = ""): void {
    const entry = this.sockets.get(id);
    if (!entry) return;
    if (entry.state === "open" && entry.socket && !entry.socket.destroyed && !entry.closeSent) {
      entry.closeSent = true;
      try {
        entry.socket.end(encodeClientFrame(0x08, encodeClosePayload(code, reason)));
      } catch {
        // Ignore write error while tearing down.
      }
    }
    this.finishClose(entry, code, reason);
  }

  closeAll(): void {
    for (const id of [...this.sockets.keys()]) {
      this.close(id, 1001, "window-reset");
    }
  }

  private writeFrame(entry: LocalWsEntry, opcode: number, payload: Buffer): void {
    if (!entry.socket || entry.socket.destroyed) return;
    try {
      entry.socket.write(encodeClientFrame(opcode, payload));
    } catch (error) {
      this.fail(entry, 1006, error instanceof Error ? error.message : "发送失败");
    }
  }

  private onData(entry: LocalWsEntry, chunk: Buffer): void {
    if (entry.state !== "open") return;
    entry.buffer = entry.buffer.length === 0 ? chunk : Buffer.concat([entry.buffer, chunk]);

    while (entry.state === "open") {
      if (entry.buffer.length < 2) return;
      const b0 = entry.buffer[0]!;
      const b1 = entry.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.fail(entry, 1002, "不支持的 WebSocket 扩展帧");
        return;
      }

      if (length === 126) {
        if (entry.buffer.length < offset + 2) return;
        length = entry.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (entry.buffer.length < offset + 8) return;
        const bigLen = entry.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_MESSAGE_BYTES)) {
          this.fail(entry, 1009, "消息内容过长");
          return;
        }
        length = Number(bigLen);
        offset += 8;
      }

      if (length > MAX_MESSAGE_BYTES) {
        this.fail(entry, 1009, "消息内容过长");
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (entry.buffer.length < offset + maskLen + length) return;

      let payload: Buffer;
      if (masked) {
        const mask = entry.buffer.subarray(offset, offset + 4);
        offset += 4;
        payload = Buffer.allocUnsafe(length);
        for (let i = 0; i < length; i++) {
          payload[i] = entry.buffer[offset + i]! ^ mask[i & 3]!;
        }
      } else {
        payload = entry.buffer.subarray(offset, offset + length);
      }
      entry.buffer = entry.buffer.subarray(offset + length);

      // Control frames (0x8..0xF) must not be fragmented and may appear between data fragments.
      if ((opcode & 0x08) !== 0) {
        if (!fin || length > 125) {
          this.fail(entry, 1002, "无效的控制帧");
          return;
        }
        if (opcode === 0x08) {
          const parsed = parseClosePayload(payload);
          if (!entry.closeSent && entry.socket && !entry.socket.destroyed) {
            entry.closeSent = true;
            try {
              entry.socket.write(encodeClientFrame(0x08, encodeClosePayload(parsed.code, parsed.reason)));
            } catch {
              // Ignore write error while closing.
            }
          }
          this.finishClose(entry, parsed.code, parsed.reason);
          return;
        }
        if (opcode === 0x09) {
          this.writeFrame(entry, 0x0a, payload);
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }
        this.fail(entry, 1002, "未知控制帧");
        return;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (entry.fragmentOpcode !== 0) {
          this.fail(entry, 1002, "未完成的分片帧");
          return;
        }
        if (opcode === 0x02) {
          this.fail(entry, 1003, "不支持二进制消息");
          return;
        }
        if (fin) {
          this.options.sendEvent({ id: entry.id, type: "message", data: payload.toString("utf8") });
        } else {
          entry.fragmentOpcode = opcode;
          entry.fragments = [Buffer.from(payload)];
          entry.fragmentBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x00) {
        if (entry.fragmentOpcode === 0) {
          this.fail(entry, 1002, "意外的续传帧");
          return;
        }
        if (entry.fragmentBytes + payload.length > MAX_MESSAGE_BYTES) {
          this.fail(entry, 1009, "消息内容过长");
          return;
        }
        entry.fragments.push(Buffer.from(payload));
        entry.fragmentBytes += payload.length;
        if (fin) {
          const joined = Buffer.concat(entry.fragments);
          entry.fragmentOpcode = 0;
          entry.fragments = [];
          entry.fragmentBytes = 0;
          this.options.sendEvent({ id: entry.id, type: "message", data: joined.toString("utf8") });
        }
        continue;
      }

      this.fail(entry, 1002, "不支持的操作码");
      return;
    }
  }

  private fail(entry: LocalWsEntry, code: number, reason: string): void {
    if (entry.state === "closed") return;
    this.options.sendEvent({ id: entry.id, type: "error", message: reason });
    this.finishClose(entry, code, reason);
  }

  private finishClose(entry: LocalWsEntry, code: number, reason: string): void {
    if (entry.state === "closed") return;
    entry.state = "closed";
    entry.pending = [];
    entry.pendingBytes = 0;
    entry.buffer = Buffer.alloc(0);
    entry.fragments = [];
    entry.fragmentBytes = 0;
    entry.fragmentOpcode = 0;
    if (this.sockets.get(entry.id) === entry) {
      this.sockets.delete(entry.id);
    }
    try { entry.req?.destroy(); } catch { /* Already destroyed. */ }
    entry.req = undefined;
    try { entry.socket?.destroy(); } catch { /* Already destroyed. */ }
    entry.socket = undefined;
    this.options.sendEvent({ id: entry.id, type: "close", code, reason });
  }
}
