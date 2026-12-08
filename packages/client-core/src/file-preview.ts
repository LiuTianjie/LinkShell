import type { MethodResult } from "@linkshell/wire";

export type FileReadResult = MethodResult<"fs.read">;

export interface FileRevisionSnapshot {
  kind: FileReadResult["kind"];
  path: string;
  size: number;
  modifiedAt: number;
}

/**
 * Thrown when a paginated `fs.read` detects that the file changed on disk between chunks.
 * Both Mobile and Desktop MUST stop appending and prompt/trigger a clean reload (F1).
 */
export class FileChangedWhileReadingError extends Error {
  constructor(
    readonly previous?: FileRevisionSnapshot,
    readonly received?: FileRevisionSnapshot,
  ) {
    super("file changed while reading");
    this.name = "FileChangedWhileReadingError";
  }
}

/** True when two `fs.read` responses belong to the exact same text file revision. */
export function isSameFileRevision(
  base: FileRevisionSnapshot,
  chunk: FileRevisionSnapshot,
): boolean {
  return (
    base.kind === "text" &&
    chunk.kind === "text" &&
    chunk.path === base.path &&
    chunk.size === base.size &&
    chunk.modifiedAt === base.modifiedAt
  );
}

/**
 * Safely appends a subsequent `fs.read` chunk to `base`, rejecting revision drift or
 * non-advancing cursors so mixed-version file previews can never occur.
 */
export function appendFileChunk(
  base: FileReadResult,
  chunk: FileReadResult,
  expectedOffset?: number,
): FileReadResult {
  const baseSnap: FileRevisionSnapshot = {
    kind: base.kind,
    path: base.path,
    size: base.size,
    modifiedAt: base.modifiedAt,
  };
  const chunkSnap: FileRevisionSnapshot = {
    kind: chunk.kind,
    path: chunk.path,
    size: chunk.size,
    modifiedAt: chunk.modifiedAt,
  };
  if (
    !isSameFileRevision(baseSnap, chunkSnap) ||
    base.nextOffset === undefined ||
    (expectedOffset !== undefined && base.nextOffset !== expectedOffset) ||
    (chunk.truncated && (chunk.nextOffset === undefined || chunk.nextOffset <= base.nextOffset)) ||
    (chunk.nextOffset !== undefined && chunk.nextOffset <= base.nextOffset)
  ) {
    throw new FileChangedWhileReadingError(baseSnap, chunkSnap);
  }
  return {
    ...chunk,
    text: (base.text ?? "") + (chunk.text ?? ""),
  };
}

export interface KnownFileRevision {
  size: number;
  modifiedAt: number;
}

export interface ReadFileAtLineOptions {
  /** Cap total bytes loaded when chasing a deep line number. */
  maxBytes?: number;
  /** Number of clean restarts from offset 0 if the file changes mid-read (default 0: throw immediately). */
  maxRestarts?: number;
  /** Previously loaded file; reused without re-downloading chunk 0 when the host returns `unchanged: true`. */
  cached?: FileReadResult;
}

function countNewlines(text: string | undefined): number {
  if (!text) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/** Counts 1-based lines in `text` without allocating a `.split("\n")` array. */
export function countTextLines(text: string | undefined): number {
  if (!text || text.length === 0) return 0;
  return countNewlines(text) + 1;
}

/**
 * Loads enough consecutive chunks of a file to reach `line`, guarding every chunk against
 * file-revision drift via `appendFileChunk` and skipping redundant chunk-0 transfers when
 * `options.cached` matches on disk (`unchanged: true`).
 */
export async function readFileAtLine(
  read: (offset?: number, knownRevision?: KnownFileRevision) => Promise<FileReadResult>,
  line?: number,
  options: ReadFileAtLineOptions = {},
): Promise<FileReadResult> {
  const maxRestarts = Math.max(0, options.maxRestarts ?? 0);
  let attempt = 0;
  let reusable = options.cached;
  for (;;) {
    try {
      const known =
        reusable && reusable.modifiedAt > 0
          ? { size: reusable.size, modifiedAt: reusable.modifiedAt }
          : undefined;
      const head = await read(undefined, known);
      let file = head.unchanged && reusable ? reusable : head;
      const revision: KnownFileRevision | undefined =
        file.modifiedAt > 0 ? { size: file.size, modifiedAt: file.modifiedAt } : undefined;
      let newlines = countNewlines(file.text);
      const lineCount = () => (file.text && file.text.length > 0 ? newlines + 1 : 0);
      while (
        file.kind === "text" &&
        line &&
        lineCount() <= line &&
        file.truncated &&
        file.nextOffset !== undefined &&
        (options.maxBytes === undefined || file.nextOffset < options.maxBytes)
      ) {
        const expectedOffset = file.nextOffset;
        const chunk = await read(expectedOffset, revision);
        file = appendFileChunk(file, chunk, expectedOffset);
        newlines += countNewlines(chunk.text);
      }
      return file;
    } catch (error) {
      if (error instanceof FileChangedWhileReadingError && attempt < maxRestarts) {
        attempt += 1;
        reusable = undefined;
        continue;
      }
      throw error;
    }
  }
}
