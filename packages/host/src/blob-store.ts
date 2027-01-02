import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionUpdate } from "@linkshell/wire";

// Content-addressed external blob store for base64 media payloads larger than 16 KB.
// Keeping screenshots/audio/attachments on disk under `<home>/blobs/<sha256>` prevents
// SQLite WAL amplification and multi-GB `state.db` growth while preserving exact retrieval.

export const BLOB_URI_PREFIX = "linkshell-blob:";
/** Payloads larger than this (base64 characters) are externalized out of SQLite. */
export const INLINE_BLOB_THRESHOLD = 16 * 1024;
const DEFAULT_MAX_BLOB_MB = 256;
const BLOB_URI_RE = /^linkshell-blob:([a-f0-9]{64})$/;
const BLOB_REF_RE = /linkshell-blob:([a-f0-9]{64})/g;
const DATA_URL_RE = /^data:((?:image|audio)\/[^;,]+);base64,/i;

const updateBlobStores = new WeakMap<object, BlobStore>();

/** Associates an event update object with the BlobStore that owns its externalized URIs. */
export function attachBlobStore(update: SessionUpdate, store: BlobStore): SessionUpdate {
  if (update && typeof update === "object") updateBlobStores.set(update, store);
  return update;
}

/** Returns the BlobStore attached to an event update, if any. */
export function blobStoreOf(update: unknown): BlobStore | undefined {
  return update && typeof update === "object" ? updateBlobStores.get(update) : undefined;
}

/** Extracts the 64-hex SHA-256 digest from a `linkshell-blob:<sha256>` URI. */
export function parseBlobUri(uri: string): string | undefined {
  const match = BLOB_URI_RE.exec(uri);
  return match?.[1];
}

/** Every blob a stored event body names, without duplicates. */
export function blobRefsIn(body: string): string[] {
  if (!body.includes(BLOB_URI_PREFIX)) return [];
  const refs = new Set<string>();
  for (const match of body.matchAll(BLOB_REF_RE)) refs.add(match[1]!);
  return [...refs];
}

/** Reads PNG / GIF / JPEG / WebP intrinsic dimensions from the leading bytes of a base64 payload. */
export function sniffImageDimensions(base64: string): { width: number; height: number } | undefined {
  if (!base64 || base64.length < 24) return undefined;
  // Decode at most the first ~32 KB (aligned to 4-char base64 quantum) so JPEG EXIF segments are skipped cheaply.
  const prefixLen = Math.min(base64.length, 44_000) & ~3;
  if (prefixLen < 16) return undefined;
  let buf: Buffer;
  try {
    buf = Buffer.from(base64.slice(0, prefixLen), "base64");
  } catch {
    return undefined;
  }
  if (buf.length < 16) return undefined;

  // PNG: 89 50 4E 47 0D 0A 1A 0A ... IHDR (bytes 12..15), width/height at offset 16..24
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[12] === 0x49 &&
    buf[13] === 0x48 &&
    buf[14] === 0x44 &&
    buf[15] === 0x52
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 && width <= 32768 && height <= 32768 ? { width, height } : undefined;
  }

  // GIF87a / GIF89a: width/height uint16LE at offset 6..10
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  // WebP: RIFF....WEBP (VP8 / VP8L / VP8X)
  if (
    buf.length >= 30 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
  }

  // JPEG: FF D8 ... scan segments for SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : undefined;
      }
      offset += segLen;
    }
  }

  return undefined;
}

function defaultMaxBytes(): number {
  const raw = process.env.LINKSHELL_BLOBS_MAX_MB;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed * 1024 * 1024);
  }
  return DEFAULT_MAX_BLOB_MB * 1024 * 1024;
}

export interface BlobStoreOptions {
  maxBytes?: number;
}

export interface BlobPruneOptions {
  /**
   * Whether a stored event still names the blob. Given, pruning removes only blobs nothing names (older than
   * `orphanGraceMs`) and never a named one, whatever the budget: evicting one would lose a picture the log still shows.
   */
  isReferenced?: (sha256: string) => boolean;
  /** An unnamed blob younger than this may belong to an event being written. Default 1 hour. */
  orphanGraceMs?: number;
}

export interface BlobPutResult {
  uri: string;
  sha256: string;
  bytes: number;
}

export class BlobStore {
  private readonly dir?: string;
  private readonly maxBytes: number;
  private readonly memory = new Map<string, { data: string; bytes: number; mtimeMs: number }>();
  private dirReady = false;

  /** Passing `undefined` creates an in-memory store (used for `:memory:` SQLite databases). */
  constructor(blobsDir?: string, options: BlobStoreOptions = {}) {
    this.dir = blobsDir;
    this.maxBytes = options.maxBytes ?? defaultMaxBytes();
  }

  get directory(): string | undefined {
    return this.dir;
  }

  putBase64(data: string): BlobPutResult {
    const sha256 = createHash("sha256").update(data, "utf8").digest("hex");
    const uri = `${BLOB_URI_PREFIX}${sha256}`;
    const bytes = Buffer.byteLength(data, "utf8");
    const now = Date.now();
    if (!this.dir) {
      this.memory.set(sha256, { data, bytes, mtimeMs: now });
      return { uri, sha256, bytes };
    }
    this.ensureDir();
    const target = join(this.dir, sha256);
    try {
      const existing = statSync(target);
      if (existing.isFile()) {
        const at = new Date(now);
        try {
          utimesSync(target, at, at);
        } catch {
          // Best-effort LRU touch.
        }
        return { uri, sha256, bytes: existing.size };
      }
    } catch {
      // Not written yet.
    }
    const tmp = join(this.dir, `.${sha256}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, target);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup error.
      }
      throw error;
    }
    return { uri, sha256, bytes };
  }

  getBase64(uriOrSha: string): string | undefined {
    const sha256 = uriOrSha.startsWith(BLOB_URI_PREFIX) ? parseBlobUri(uriOrSha) : /^[a-f0-9]{64}$/.test(uriOrSha) ? uriOrSha : undefined;
    if (!sha256) return undefined;
    if (!this.dir) {
      const entry = this.memory.get(sha256);
      if (!entry) return undefined;
      entry.mtimeMs = Date.now();
      return entry.data;
    }
    const target = join(this.dir, sha256);
    try {
      const data = readFileSync(target, "utf8");
      const now = new Date();
      try {
        utimesSync(target, now, now);
      } catch {
        // Best-effort LRU touch on read.
      }
      return data;
    } catch {
      return undefined;
    }
  }

  has(uriOrSha: string): boolean {
    const sha256 = uriOrSha.startsWith(BLOB_URI_PREFIX) ? parseBlobUri(uriOrSha) : /^[a-f0-9]{64}$/.test(uriOrSha) ? uriOrSha : undefined;
    if (!sha256) return false;
    if (!this.dir) return this.memory.has(sha256);
    try {
      return statSync(join(this.dir, sha256)).isFile();
    } catch {
      return false;
    }
  }

  /**
   * Without `isReferenced`: evicts least-recently-used blobs until total size is at or below `budgetBytes`.
   * With it: removes unnamed blobs only (see `BlobPruneOptions`).
   */
  prune(
    budgetBytes = this.maxBytes,
    options: BlobPruneOptions = {},
  ): { removedFiles: number; reclaimedBytes: number; remainingBytes: number } {
    const cap = Math.max(0, Math.trunc(budgetBytes));
    const { isReferenced } = options;
    const orphanBefore = Date.now() - (options.orphanGraceMs ?? 60 * 60_000);
    // With references known, only orphans go; otherwise plain LRU down to the budget.
    const evictable = (sha: string, mtimeMs: number, total: number): boolean =>
      isReferenced ? mtimeMs < orphanBefore && !isReferenced(sha) : total > cap;
    if (!this.dir) {
      const entries = [...this.memory.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
      let total = entries.reduce((sum, [, entry]) => sum + entry.bytes, 0);
      let removedFiles = 0;
      let reclaimedBytes = 0;
      for (const [sha, entry] of entries) {
        if (!isReferenced && total <= cap) break;
        if (!evictable(sha, entry.mtimeMs, total)) continue;
        this.memory.delete(sha);
        total -= entry.bytes;
        removedFiles++;
        reclaimedBytes += entry.bytes;
      }
      return { removedFiles, reclaimedBytes, remainingBytes: total };
    }

    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return { removedFiles: 0, reclaimedBytes: 0, remainingBytes: 0 };
    }
    const entries: { sha: string; path: string; size: number; mtimeMs: number }[] = [];
    let total = 0;
    const now = Date.now();
    for (const name of names) {
      const full = join(this.dir, name);
      if (name.endsWith(".tmp")) {
        // Reap orphaned atomic-write temp files older than 5 minutes.
        try {
          const st = statSync(full);
          if (now - st.mtimeMs > 5 * 60_000) unlinkSync(full);
        } catch {
          // Ignore concurrent unlink.
        }
        continue;
      }
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        entries.push({ sha: name, path: full, size: st.size, mtimeMs: st.mtimeMs });
        total += st.size;
      } catch {
        // Ignore files removed concurrently.
      }
    }
    if (!isReferenced && total <= cap) return { removedFiles: 0, reclaimedBytes: 0, remainingBytes: total };
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let removedFiles = 0;
    let reclaimedBytes = 0;
    for (const entry of entries) {
      if (!isReferenced && total <= cap) break;
      if (!evictable(entry.sha, entry.mtimeMs, total)) continue;
      try {
        unlinkSync(entry.path);
        total -= entry.size;
        removedFiles++;
        reclaimedBytes += entry.size;
      } catch {
        // Ignore concurrent deletion.
      }
    }
    return { removedFiles, reclaimedBytes, remainingBytes: total };
  }

  /**
   * Replaces inline base64 images/audio/resource blobs > 16 KB with `linkshell-blob:<sha256>`
   * references while keeping small metadata (mimeType, dimensions, annotations) intact.
   */
  externalizeUpdate(update: SessionUpdate): SessionUpdate {
    const next = this.walkExternalize(update) as SessionUpdate;
    return attachBlobStore(next, this);
  }

  private walkExternalize(value: unknown): unknown {
    if (Array.isArray(value)) {
      let out: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const entry = value[i];
        const next = this.walkExternalize(entry);
        if (next !== entry) (out ??= value.slice())[i] = next;
      }
      return out ?? value;
    }
    if (!value || typeof value !== "object") return value;

    const record = value as Record<string, unknown>;
    if ((record.type === "image" || record.type === "audio") && typeof record.mimeType === "string") {
      if (typeof record.data === "string" && record.data.length > INLINE_BLOB_THRESHOLD) {
        const { uri } = this.putBase64(record.data);
        const { data: _data, ...rest } = record;
        const dims =
          record.type === "image" && (typeof record.width !== "number" || typeof record.height !== "number")
            ? sniffImageDimensions(record.data)
            : undefined;
        return { ...rest, ...(dims ? { width: dims.width, height: dims.height } : {}), uri };
      }
      if (typeof record.uri === "string" && record.uri.length > INLINE_BLOB_THRESHOLD) {
        const match = DATA_URL_RE.exec(record.uri);
        if (match) {
          const payload = record.uri.slice(match[0].length);
          if (payload.length > INLINE_BLOB_THRESHOLD) {
            const { uri } = this.putBase64(payload);
            const dims =
              record.type === "image" && (typeof record.width !== "number" || typeof record.height !== "number")
                ? sniffImageDimensions(payload)
                : undefined;
            return { ...record, mimeType: match[1]!, ...(dims ? { width: dims.width, height: dims.height } : {}), uri };
          }
        }
      }
    }

    // Anthropic's content block (Claude's tool results in `rawOutput`): {type:"image", source:{type:"base64", media_type, data}}.
    if (record.type === "image" && record.source && typeof record.source === "object") {
      const source = record.source as Record<string, unknown>;
      if (source.type === "base64" && typeof source.data === "string" && source.data.length > INLINE_BLOB_THRESHOLD) {
        const { uri } = this.putBase64(source.data);
        const { data: _data, type: _type, ...rest } = source;
        return { ...record, source: { ...rest, type: "linkshell-blob", uri } };
      }
    }

    if (record.type === "resource" && record.resource && typeof record.resource === "object") {
      const resource = record.resource as Record<string, unknown>;
      if (typeof resource.blob === "string" && resource.blob.length > INLINE_BLOB_THRESHOLD) {
        const { uri } = this.putBase64(resource.blob);
        const { blob: _blob, ...rest } = resource;
        return { ...record, resource: { ...rest, assetUri: uri } };
      }
    }

    let out: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(record)) {
      const next = key === "rawOutput" ? this.walkRawOutput(entry) : this.walkExternalize(entry);
      if (next !== entry) (out ??= { ...record })[key] = next;
    }
    return out ?? value;
  }

  /**
   * A tool's raw result is the agent's own JSON, read by no client for its pictures: besides the shapes above,
   * any large `data:` URL in it (Codex's browser screenshots under `_meta`) becomes a bare blob URI.
   */
  private walkRawOutput(value: unknown): unknown {
    return this.externalizeDataUrls(this.walkExternalize(value));
  }

  private externalizeDataUrls(value: unknown): unknown {
    if (typeof value === "string") {
      if (value.length <= INLINE_BLOB_THRESHOLD) return value;
      const match = DATA_URL_RE.exec(value);
      if (!match || value.length - match[0].length <= INLINE_BLOB_THRESHOLD) return value;
      return this.putBase64(value.slice(match[0].length)).uri;
    }
    if (Array.isArray(value)) {
      let out: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const next = this.externalizeDataUrls(value[i]);
        if (next !== value[i]) (out ??= value.slice())[i] = next;
      }
      return out ?? value;
    }
    if (!value || typeof value !== "object") return value;
    let out: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const next = this.externalizeDataUrls(entry);
      if (next !== entry) (out ??= { ...(value as Record<string, unknown>) })[key] = next;
    }
    return out ?? value;
  }

  private ensureDir(): void {
    if (this.dirReady || !this.dir) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.dirReady = true;
  }
}
