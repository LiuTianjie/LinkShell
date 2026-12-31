import { fromBase64, RPC_METHOD_NOT_FOUND, RpcError } from "@linkshell/wire";
import type { HostLink } from "./host-link.js";

export interface DownloadProgress { received: number; total: number }
export interface DownloadOptions {
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  /** A browser without a streaming file writer may need a memory limit. */
  maxBytes?: number;
}

export function downloadName(path: string): string {
  // eslint-disable-next-line no-control-regex -- Host names must not carry control characters into a local save dialog.
  return (path.split(/[\\/]/).pop() || "download").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/^\.+$|[. ]+$/g, "_");
}

export function mediaKind(path: string): "photo" | "video" | undefined {
  if (/\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i.test(path)) return "photo";
  if (/\.(mp4|mov|m4v|webm|mkv|avi|3gp)$/i.test(path)) return "video";
  return undefined;
}

// Players hold the complete movie locally for seeking. Larger files still
// open through the normal file viewer and streaming download path.
export const MAX_RECORDING_BYTES = 64 * 1024 * 1024;

export function recordingMime(path: string) {
  if (/\.webm$/i.test(path)) return "video/webm";
  if (/\.(mp4|m4v)$/i.test(path)) return "video/mp4";
  if (/\.mov$/i.test(path)) return "video/quicktime";
  return undefined;
}

export class DownloadSizeLimitError extends Error {
  constructor() {
    super("文件过大，请使用支持选择保存位置的浏览器（如 Chrome 或 Edge）下载。");
    this.name = "DownloadSizeLimitError";
  }
}

export function downloadAborted(): Error {
  return Object.assign(new Error("已取消下载"), { name: "AbortError" });
}

function untilAborted<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(downloadAborted());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    // The RPC can finish later; consume its result without retaining the UI or writer.
    void request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Chunk size (512 KiB, within protocol 1 MiB cap) and pipelined window depth for WAN BDP throughput. */
const DOWNLOAD_CHUNK_BYTES = 524_288;
const DOWNLOAD_WINDOW_CONCURRENCY = 6;

interface RawDownloadPart {
  size: number;
  revision: string;
  data: string;
  nextOffset: number;
  done: boolean;
}

function callDownloadChunk(
  link: Pick<HostLink, "call">,
  params: { path: string; offset: number; maxBytes: number; revision?: string },
  signal?: AbortSignal,
): Promise<RawDownloadPart> {
  return untilAborted(link.call("fs.download", params, 30_000), signal).catch((error: unknown) => {
    if (error instanceof RpcError && (error.code === RPC_METHOD_NOT_FOUND || error.appCode === "host_outdated")) {
      throw new Error("这台电脑的 LinkShell 尚不支持下载，请先更新电脑端。");
    }
    throw error;
  });
}

function decodeValidatedChunk(
  part: RawDownloadPart,
  requestedOffset: number,
  requestedMaxBytes: number,
  expectedSize: number,
  expectedRevision: string,
): Uint8Array {
  if (part.revision !== expectedRevision || part.size !== expectedSize) {
    throw new Error("文件已变化，请重新下载。");
  }
  const bytes = fromBase64(part.data);
  if (
    bytes.length > requestedMaxBytes ||
    part.nextOffset !== requestedOffset + bytes.length ||
    part.nextOffset > expectedSize ||
    part.done !== (part.nextOffset === expectedSize) ||
    (!part.done && bytes.length === 0)
  ) {
    throw new Error("文件下载不完整，请重试。");
  }
  return bytes;
}

/**
 * Downloads a file using a probe chunk followed by a bounded concurrent sliding window
 * (`6 × 512 KiB`, max 3 MiB in flight) while writing strictly in byte-offset order and
 * backpressuring new requests behind `write()`.
 */
export async function downloadFile(
  link: Pick<HostLink, "call">,
  path: string,
  write: (bytes: Uint8Array) => void | Promise<void>,
  options: DownloadOptions = {},
): Promise<void> {
  const check = () => {
    if (options.signal?.aborted) throw downloadAborted();
  };

  check();
  const firstPart = await callDownloadChunk(
    link,
    { path, offset: 0, maxBytes: DOWNLOAD_CHUNK_BYTES },
    options.signal,
  );
  check();
  if (options.maxBytes !== undefined && firstPart.size > options.maxBytes) {
    throw new DownloadSizeLimitError();
  }
  const revision = firstPart.revision;
  const totalSize = firstPart.size;
  const firstBytes = decodeValidatedChunk(firstPart, 0, DOWNLOAD_CHUNK_BYTES, totalSize, revision);
  await write(firstBytes);
  check();
  let received = firstPart.nextOffset;
  options.onProgress?.({ received, total: totalSize });
  if (firstPart.done) return;

  // Match the server's returned stride if smaller than 512 KiB (e.g. legacy caps or small-chunk mocks).
  const stride = Math.max(1, Math.min(DOWNLOAD_CHUNK_BYTES, firstBytes.length));
  const baseOffset = firstPart.nextOffset;
  const remainingBytes = totalSize - baseOffset;
  const totalSlots = Math.ceil(remainingBytes / stride);

  const readySlots = new Map<number, Uint8Array>();
  let nextIssueSlot = 0;
  let nextWriteSlot = 0;
  let inFlight = 0;
  let fatalError: unknown;
  let stopped = false;

  await new Promise<void>((resolve, reject) => {
    let draining = false;

    const fail = (err: unknown) => {
      if (stopped) return;
      stopped = true;
      fatalError = options.signal?.aborted ? downloadAborted() : err;
      readySlots.clear();
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      reject(fatalError);
    };

    const onAbort = () => fail(downloadAborted());
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) {
        onAbort();
        return;
      }
    }

    const fetchSlot = async (slot: number): Promise<Uint8Array> => {
      const slotStart = baseOffset + slot * stride;
      const slotEnd = Math.min(totalSize, slotStart + stride);
      let cursor = slotStart;
      const pieces: Uint8Array[] = [];
      while (cursor < slotEnd) {
        if (stopped || options.signal?.aborted) throw downloadAborted();
        const want = slotEnd - cursor;
        const part = await callDownloadChunk(
          link,
          { path, offset: cursor, maxBytes: want, revision },
          options.signal,
        );
        if (stopped || options.signal?.aborted) throw downloadAborted();
        const bytes = decodeValidatedChunk(part, cursor, want, totalSize, revision);
        pieces.push(bytes);
        cursor = part.nextOffset;
      }
      if (pieces.length === 1) return pieces[0]!;
      const merged = new Uint8Array(slotEnd - slotStart);
      let pos = 0;
      for (const p of pieces) {
        merged.set(p, pos);
        pos += p.length;
      }
      return merged;
    };

    const pump = () => {
      if (stopped) return;
      if (options.signal?.aborted) {
        fail(downloadAborted());
        return;
      }
      while (
        !stopped &&
        nextIssueSlot < totalSlots &&
        nextIssueSlot - nextWriteSlot < DOWNLOAD_WINDOW_CONCURRENCY &&
        inFlight < DOWNLOAD_WINDOW_CONCURRENCY
      ) {
        const slot = nextIssueSlot++;
        inFlight += 1;
        void fetchSlot(slot).then(
          (bytes) => {
            inFlight -= 1;
            if (stopped) return;
            readySlots.set(slot, bytes);
            void drain();
          },
          (err: unknown) => {
            inFlight -= 1;
            fail(err);
          },
        );
      }
    };

    const drain = async () => {
      if (draining || stopped) return;
      draining = true;
      try {
        while (!stopped && readySlots.has(nextWriteSlot)) {
          if (options.signal?.aborted) {
            fail(downloadAborted());
            return;
          }
          const bytes = readySlots.get(nextWriteSlot)!;
          readySlots.delete(nextWriteSlot);
          await write(bytes);
          if (stopped) return;
          if (options.signal?.aborted) {
            fail(downloadAborted());
            return;
          }
          received += bytes.length;
          nextWriteSlot += 1;
          options.onProgress?.({ received, total: totalSize });
          pump();
        }
        if (!stopped) {
          if (nextWriteSlot >= totalSlots) {
            stopped = true;
            if (options.signal) options.signal.removeEventListener("abort", onAbort);
            resolve();
          } else {
            pump();
          }
        }
      } catch (err) {
        fail(err);
      } finally {
        draining = false;
      }
    };

    pump();
  });
}
