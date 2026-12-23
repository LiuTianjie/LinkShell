import { closeSync, createReadStream, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { pipeline, type Readable, type Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";

/**
 * Codex's rollout files, for the few things read from them directly (see README.md here).
 * Codex compresses a rollout it hasn't written for about a week in place (`<name>.jsonl`
 * becomes `<name>.jsonl.zst`) and moves an archived one to `archived_sessions/`, while its
 * app-server goes on reporting the path the thread was created with. Every direct read goes
 * through this module, so the two forms are one file to the rest of the host.
 *
 * Reading can fail (no zstd in this Node, a file that is gone, one too large to look through):
 * the answer is then "nothing known" (undefined, or `RolloutUnreadable` from `rolloutLines`).
 * That is never "the thread doesn't exist" or "nothing is pending": a caller keeps what it knew.
 */

// node:zlib has zstd from Node 22.15; the host runs on 22.13 too, so it is looked up, not imported by name.
const createZstdDecompress = (zlib as unknown as { createZstdDecompress?: () => Transform }).createZstdDecompress;

/** Whether this Node can read compressed rollouts at all. */
export const zstdAvailable = typeof createZstdDecompress === "function";

const ROLLOUT_NAME = /^rollout-.+-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;
/** A rollout is kept under the day it was created, which its name begins with. */
const ROLLOUT_DAY = /^rollout-(\d{4})-(\d{2})-(\d{2})T/;
const COMPRESSED = ".zst";

/** The thread a rollout file belongs to, by its name (`rollout-<time>-<thread id>.jsonl[.zst]`). */
export function rolloutThreadId(fileName: string): string | undefined {
  return ROLLOUT_NAME.exec(fileName)?.[1];
}

/** Whether a file name is a JSONL log as written, or one Codex compressed. */
export function logFileKind(fileName: string): "plain" | "compressed" | undefined {
  if (fileName.endsWith(".jsonl")) return "plain";
  return fileName.endsWith(`.jsonl${COMPRESSED}`) ? "compressed" : undefined;
}

/** The name a log has when it is not compressed: the same for both forms of one file. */
export function plainLogName(fileName: string): string {
  return fileName.endsWith(COMPRESSED) ? fileName.slice(0, -COMPRESSED.length) : fileName;
}

/** A rollout as it is on disk now. */
export interface RolloutFile {
  path: string;
  compressed: boolean;
  size: number;
  mtimeMs: number;
}

function fileAt(path: string): RolloutFile | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { path, compressed: path.endsWith(COMPRESSED), size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The file behind the path Codex reports for a thread. That path can name a form that is no
 * longer there (compressed since) or a place the file has left (archived or restored since):
 * the same file is looked for as written, compressed, under `archived_sessions/` and under
 * `sessions/<year>/<month>/<day>/`. The uncompressed form wins when both exist: it is the one
 * being written. Undefined says only that no file was found where this host knows to look.
 */
export function resolveRollout(reported: string, codexHome?: string): RolloutFile | undefined {
  const name = plainLogName(basename(reported));
  const directories = [dirname(reported)];
  const home = codexHome ?? homeOf(reported);
  const day = ROLLOUT_DAY.exec(name);
  if (home) directories.push(join(home, "archived_sessions"));
  if (home && day) directories.push(join(home, "sessions", day[1]!, day[2]!, day[3]!));
  for (const directory of new Set(directories)) {
    const found = fileAt(join(directory, name)) ?? fileAt(join(directory, name + COMPRESSED));
    if (found) return found;
  }
  return undefined;
}

/** The Codex home a reported path lies in, when the path says so. */
function homeOf(reported: string): string | undefined {
  const parts = dirname(reported).split(sep);
  const at = Math.max(parts.lastIndexOf("sessions"), parts.lastIndexOf("archived_sessions"));
  return at > 0 ? parts.slice(0, at).join(sep) : undefined;
}

/** Changes whenever the file does, including when Codex compresses it or writes it out again. */
export function rolloutStamp(file: RolloutFile): string {
  return `${file.compressed ? "zst:" : ""}${file.mtimeMs}:${file.size}`;
}

export class RolloutUnreadable extends Error {
  constructor(readonly reason: "no-zstd" | "too-large") {
    super(reason === "no-zstd" ? "this Node.js cannot read zstd-compressed rollouts (needs 22.15+)" : "rollout exceeds the read limit");
  }
}

/** The file's content as a stream, decompressed as it is read. */
function decoded(file: Pick<RolloutFile, "path" | "compressed">): { stream: Readable; close(): void } {
  if (file.compressed && !createZstdDecompress) throw new RolloutUnreadable("no-zstd");
  const source = createReadStream(file.path);
  if (!file.compressed || !createZstdDecompress) return { stream: source, close: () => source.destroy() };
  const decompress = createZstdDecompress();
  // (pipeline, not pipe: a read error must end the decompressed stream, or its reader waits for ever.)
  pipeline(source, decompress, () => {});
  return { stream: decompress, close: () => { source.destroy(); decompress.destroy(); } };
}

/**
 * The file's lines in order. Rollouts run to hundreds of megabytes, so neither the file nor its
 * decompressed content is ever held whole: only the line being read. Throws `RolloutUnreadable`
 * when the file is compressed and this Node has no zstd, or when its content is longer than
 * `maxBytes`; other failures are the file system's or the decompressor's.
 */
export async function* rolloutLines(file: Pick<RolloutFile, "path" | "compressed">, maxBytes = Infinity): AsyncGenerator<string> {
  const { stream, close } = decoded(file);
  const decoder = new StringDecoder("utf8");
  // (The pieces of one line: a line of tool output can span thousands of chunks.)
  let pieces: string[] = [];
  let bytes = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new RolloutUnreadable("too-large");
      const text = decoder.write(chunk);
      let from = 0;
      for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", from)) {
        pieces.push(text.slice(from, at));
        yield pieces.length === 1 ? pieces[0]! : pieces.join("");
        pieces = [];
        from = at + 1;
      }
      if (from < text.length) pieces.push(text.slice(from));
    }
    pieces.push(decoder.end());
    const last = pieces.join("");
    if (last) yield last;
  } finally {
    close();
  }
}

/** The end of a rollout's content, decompressed: `read` gives the bytes from `start` up to `end`. */
export interface RolloutTail {
  size: number;
  read(start: number, end: number): Buffer;
}

function readPlainTail<T>(path: string, read: (tail: RolloutTail) => T): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    return read({
      size: fstatSync(fd).size,
      read: (start, end) => {
        const bytes = Buffer.alloc(end - start);
        readSync(fd, bytes, 0, bytes.length, start);
        return bytes;
      },
    });
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** A compressed rollout can only be read from its start: larger than this, its end is not looked for. */
const MAX_COMPRESSED_TAIL_SOURCE = 64 * 1024 * 1024;

/**
 * Reads from the end of a rollout, whichever form it is in. `read` may ask for the last
 * `limit` bytes at most. A compressed file is decompressed from its start (zstd can't seek),
 * off the event loop and keeping only those bytes; that costs time in proportion to the file,
 * so a caller with many threads reads one only when it has something to learn from it.
 * Undefined: nothing known.
 */
export async function readRolloutTail<T>(file: RolloutFile, limit: number, read: (tail: RolloutTail) => T): Promise<T | undefined> {
  if (!file.compressed) return readPlainTail(file.path, read);
  if (file.size > MAX_COMPRESSED_TAIL_SOURCE) return undefined;
  let content: ReturnType<typeof decoded>;
  try {
    content = decoded(file);
  } catch {
    return undefined;
  }
  try {
    const kept: Buffer[] = [];
    let keptBytes = 0;
    let size = 0;
    for await (const chunk of content.stream as AsyncIterable<Buffer>) {
      size += chunk.length;
      kept.push(chunk);
      keptBytes += chunk.length;
      while (kept.length > 1 && keptBytes - kept[0]!.length >= limit) keptBytes -= kept.shift()!.length;
    }
    const tail = Buffer.concat(kept);
    const offset = size - tail.length;
    return read({
      size,
      read: (start, end) => {
        if (start < offset) throw new RangeError("before the part of the rollout that was kept");
        return tail.subarray(start - offset, end - offset);
      },
    });
  } catch {
    return undefined;
  } finally {
    content.close();
  }
}
