import { randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Full-duplex `0o600` Unix Domain Socket framing shared with `LinkShell.app`.
 * Header (12 bytes big-endian):
 *   [u8 version=1][u8 kind][u16 flags BE][u32 metaLen BE][u32 payloadLen BE]
 */
export const LIVE_PIPE_VERSION = 1;
export const LIVE_PIPE_HEADER_BYTES = 12;
export const LIVE_AUDIO_META_BYTES = 8;
export const LIVE_PIPE_MAX_META_BYTES = 16 * 1024;
export const LIVE_PIPE_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
/** Drop stale downlink AI audio chunks when UDS write backlog exceeds ~5.3s of 24kHz PCM16. */
export const LIVE_PIPE_MAX_WRITE_BACKLOG_BYTES = 256 * 1024;

export const LIVE_FRAME_VIDEO = 0x01;
export const LIVE_FRAME_MIC_UPLINK = 0x02;
export const LIVE_FRAME_AI_AUDIO = 0x03;
export const LIVE_FRAME_AI_AUDIO_FLUSH = 0x04;
export const LIVE_FRAME_AX_SNAPSHOT = 0x05;

export const VIDEO_FLAG_IS_ROI = 0x01;
export const VIDEO_FLAG_IS_SETTLE_REFINE = 0x02;
export const MIC_FLAG_VOICE_ACTIVE = 0x01;
export const MIC_FLAG_SPEECH_END = 0x02;
export const AI_AUDIO_FLAG_DUCK_DESKTOP = 0x01;

export interface LivePipeFrame {
  version: number;
  kind: number;
  flags: number;
  meta: Buffer;
  payload: Buffer;
}

export interface LiveAudioMeta {
  sampleRate: number;
  epoch: number;
  channels: number;
}

export function encodeAudioMeta(meta: LiveAudioMeta): Buffer {
  const buf = Buffer.allocUnsafe(LIVE_AUDIO_META_BYTES);
  buf.writeUInt32BE(meta.sampleRate >>> 0, 0);
  buf.writeUInt16BE(meta.epoch & 0xffff, 4);
  buf.writeUInt16BE(meta.channels & 0xffff, 6);
  return buf;
}

export function decodeAudioMeta(meta: Buffer): LiveAudioMeta | undefined {
  if (meta.length < LIVE_AUDIO_META_BYTES) return undefined;
  return {
    sampleRate: meta.readUInt32BE(0),
    epoch: meta.readUInt16BE(4),
    channels: meta.readUInt16BE(6),
  };
}

export function encodeLivePipeFrame(kind: number, flags: number, meta: Buffer, payload: Buffer): Buffer {
  if (meta.length > LIVE_PIPE_MAX_META_BYTES) {
    throw new Error(`live pipe meta exceeds ${LIVE_PIPE_MAX_META_BYTES} bytes`);
  }
  if (payload.length > LIVE_PIPE_MAX_PAYLOAD_BYTES) {
    throw new Error(`live pipe payload exceeds ${LIVE_PIPE_MAX_PAYLOAD_BYTES} bytes`);
  }
  const header = Buffer.allocUnsafe(LIVE_PIPE_HEADER_BYTES);
  header.writeUInt8(LIVE_PIPE_VERSION, 0);
  header.writeUInt8(kind & 0xff, 1);
  header.writeUInt16BE(flags & 0xffff, 2);
  header.writeUInt32BE(meta.length >>> 0, 4);
  header.writeUInt32BE(payload.length >>> 0, 8);
  return Buffer.concat([header, meta, payload]);
}

/**
 * Streaming decoder using a chunk queue instead of eager `Buffer.concat` on every socket read.
 */
export class LivePipeDecoder {
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  push(chunk: Buffer, onFrame: (frame: LivePipeFrame) => void): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;

    while (this.totalBytes >= LIVE_PIPE_HEADER_BYTES) {
      const header = this.peek(LIVE_PIPE_HEADER_BYTES);
      const version = header.readUInt8(0);
      const kind = header.readUInt8(1);
      const flags = header.readUInt16BE(2);
      const metaLen = header.readUInt32BE(4);
      const payloadLen = header.readUInt32BE(8);

      if (version !== LIVE_PIPE_VERSION) {
        this.reset();
        throw new Error(`unsupported live pipe version: ${version}`);
      }
      if (metaLen > LIVE_PIPE_MAX_META_BYTES) {
        this.reset();
        throw new Error(`live pipe meta too large: ${metaLen}`);
      }
      if (payloadLen > LIVE_PIPE_MAX_PAYLOAD_BYTES) {
        this.reset();
        throw new Error(`live pipe payload too large: ${payloadLen}`);
      }

      const frameLen = LIVE_PIPE_HEADER_BYTES + metaLen + payloadLen;
      if (this.totalBytes < frameLen) break;

      this.consume(LIVE_PIPE_HEADER_BYTES);
      const meta = metaLen > 0 ? this.consume(metaLen) : Buffer.alloc(0);
      const payload = payloadLen > 0 ? this.consume(payloadLen) : Buffer.alloc(0);
      onFrame({ version, kind, flags, meta, payload });
    }
  }

  reset(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }

  private peek(len: number): Buffer {
    const first = this.chunks[0]!;
    if (first.length >= len) return first.subarray(0, len);
    const out = Buffer.allocUnsafe(len);
    let offset = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, len - offset);
      chunk.copy(out, offset, 0, take);
      offset += take;
      if (offset >= len) break;
    }
    return out;
  }

  private consume(len: number): Buffer {
    if (len === 0) return Buffer.alloc(0);
    const first = this.chunks[0]!;
    if (first.length >= len) {
      const slice = first.subarray(0, len);
      this.totalBytes -= len;
      if (first.length === len) this.chunks.shift();
      else this.chunks[0] = first.subarray(len);
      return slice;
    }
    const out = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const head = this.chunks[0]!;
      const take = Math.min(head.length, len - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    this.totalBytes -= len;
    return out;
  }
}

export interface LiveBinaryPipeListeners {
  onFrame(frame: LivePipeFrame): void;
  onError?(error: Error): void;
  onClose?(): void;
}

/**
 * Single-client `0o600` Unix Domain Socket server carrying high-frequency binary
 * Live media & AX frames without blocking `Link.swift`'s main-thread NDJSON loop.
 */
export class LiveBinaryPipeServer {
  readonly path: string;
  private server?: Server;
  private socket?: Socket;
  private closed = false;
  private droppedAiAudioFrames = 0;

  constructor(
    private readonly listeners: LiveBinaryPipeListeners,
    customPath?: string,
  ) {
    this.path = customPath ?? join(tmpdir(), `linkshell-live-${process.pid}-${randomBytes(4).toString("hex")}.sock`);
  }

  get droppedAudioFrames(): number {
    return this.droppedAiAudioFrames;
  }

  listen(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("live pipe already closed"));
    return new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => {
        // Single helper app connection per live session.
        server.close();
        rmSync(this.path, { force: true });
        this.server = undefined;
        if (this.closed) {
          socket.destroy();
          return;
        }
        this.adopt(socket);
      });
      server.once("error", reject);
      server.listen(this.path, () => {
        server.off("error", reject);
        if (process.platform !== "win32") {
          try {
            chmodSync(this.path, 0o600);
          } catch {
            // Best-effort chmod.
          }
        }
        this.server = server;
        resolve();
      });
    });
  }

  private adopt(socket: Socket): void {
    this.socket = socket;
    const decoder = new LivePipeDecoder();
    socket.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      const decoded: LivePipeFrame[] = [];
      try {
        decoder.push(chunk, (frame) => decoded.push(frame));
      } catch (error) {
        this.listeners.onError?.(error instanceof Error ? error : new Error(String(error)));
        socket.destroy();
        return;
      }
      for (const frame of decoded) {
        if (this.closed) return;
        try {
          this.listeners.onFrame(frame);
        } catch (error) {
          this.listeners.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    socket.on("error", (error) => {
      this.listeners.onError?.(error);
    });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = undefined;
      this.listeners.onClose?.();
    });
  }

  private writeFrame(frame: Buffer): boolean {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return false;
    try {
      this.socket.write(frame, (err) => {
        if (err && !this.closed) {
          this.listeners.onError?.(err);
        }
      });
      return true;
    } catch (error) {
      if (!this.closed) {
        this.listeners.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      return false;
    }
  }

  sendAiAudio(pcm16: Buffer, sampleRate: number, audioEpoch: number, duckDesktop = true): boolean {
    if (!this.socket || this.socket.destroyed || !this.socket.writable || pcm16.length === 0) return false;
    if (this.socket.writableLength > LIVE_PIPE_MAX_WRITE_BACKLOG_BYTES) {
      this.droppedAiAudioFrames += 1;
      return false;
    }
    const meta = encodeAudioMeta({ sampleRate, epoch: audioEpoch, channels: 1 });
    const flags = duckDesktop ? AI_AUDIO_FLAG_DUCK_DESKTOP : 0;
    const maxChunk = LIVE_PIPE_MAX_PAYLOAD_BYTES & ~1;
    if (pcm16.length <= maxChunk) {
      return this.writeFrame(encodeLivePipeFrame(LIVE_FRAME_AI_AUDIO, flags, meta, pcm16));
    }
    let ok = true;
    for (let offset = 0; offset < pcm16.length; offset += maxChunk) {
      const slice = pcm16.subarray(offset, Math.min(pcm16.length, offset + maxChunk));
      if (!this.writeFrame(encodeLivePipeFrame(LIVE_FRAME_AI_AUDIO, flags, meta, slice))) {
        ok = false;
        break;
      }
    }
    return ok;
  }

  sendAudioFlush(audioEpoch: number, sampleRate = 24000): boolean {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return false;
    const meta = encodeAudioMeta({ sampleRate, epoch: audioEpoch, channels: 1 });
    return this.writeFrame(encodeLivePipeFrame(LIVE_FRAME_AI_AUDIO_FLUSH, 0, meta, Buffer.alloc(0)));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket?.destroy();
    this.socket = undefined;
    this.server?.close();
    this.server = undefined;
    rmSync(this.path, { force: true });
  }
}
