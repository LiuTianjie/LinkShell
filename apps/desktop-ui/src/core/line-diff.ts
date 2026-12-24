import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  changeLines,
  changeStat,
  diffLines,
  diffStat,
  hunks,
  type DiffLine,
} from "@linkshell/client-core";

export { changeLines, changeStat, diffLines, diffStat, hunks };
export type { DiffLine };

/** Half-open `[start, end)` UTF-16 character range within a single diff line. */
export interface InlineDiffRange {
  start: number;
  end: number;
}

export interface InlineDiffResult {
  oldSpans: InlineDiffRange[];
  newSpans: InlineDiffRange[];
}

export interface StyledTokenSlice {
  content: string;
  color?: string;
}

export interface DiffTokenSegment {
  changed: boolean;
  tokens: StyledTokenSlice[];
}

interface InlineToken {
  text: string;
  start: number;
  end: number;
  isWs: boolean;
}

const MAX_INLINE_DIFF_CHARS = 500;
const MAX_INLINE_DP_CELLS = 65_536;
const MIN_INLINE_SIMILARITY = 0.3;

// Tokenize by CJK/Kana/Hangul characters individually (so edits inside Chinese/Japanese strings
// highlight only changed characters), non-CJK word/identifier runs together (clean syntax bounds),
// single whitespace characters (clean indent diffs), and single Unicode code points for punctuation/emoji.
const INLINE_TOKEN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}_$])+|[ \t\r]|./gu;

function tokenizeForInlineDiff(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    const value = match[0];
    const start = match.index;
    const end = start + value.length;
    const ch = value.charCodeAt(0);
    const isWs =
      value.length === 1 &&
      (ch === 32 || ch === 9 || ch === 13 || ch === 10 || ch === 160);
    tokens.push({ text: value, start, end, isWs });
  }
  return tokens;
}

function mergeRanges(tokens: readonly InlineToken[], indices: readonly number[]): InlineDiffRange[] {
  const ranges: InlineDiffRange[] = [];
  for (const idx of indices) {
    const tok = tokens[idx]!;
    const prev = ranges[ranges.length - 1];
    if (prev && tok.start <= prev.end) {
      if (tok.end > prev.end) prev.end = tok.end;
    } else {
      ranges.push({ start: tok.start, end: tok.end });
    }
  }
  return ranges;
}

const EMPTY_INLINE_DIFF: InlineDiffResult = { oldSpans: [], newSpans: [] };

/**
 * Computes word/token-level intra-line diff spans `[start, end)` for a paired old/new line.
 * Skips lines that are identical, empty on either side, longer than 500 chars, or less than
 * 30% similar on non-whitespace characters so wholesale rewrites stay visually clean.
 */
export function computeInlineDiffRanges(
  oldText: string,
  newText: string,
): InlineDiffResult {
  if (
    oldText === newText ||
    oldText.length === 0 ||
    newText.length === 0 ||
    oldText.length > MAX_INLINE_DIFF_CHARS ||
    newText.length > MAX_INLINE_DIFF_CHARS
  ) {
    return EMPTY_INLINE_DIFF;
  }

  const oldTokens = tokenizeForInlineDiff(oldText);
  const newTokens = tokenizeForInlineDiff(newText);

  let oldNonWs = 0;
  for (const tok of oldTokens) if (!tok.isWs) oldNonWs += tok.text.length;
  let newNonWs = 0;
  for (const tok of newTokens) if (!tok.isWs) newNonWs += tok.text.length;
  const maxNonWs = Math.max(oldNonWs, newNonWs);
  if (maxNonWs === 0) return EMPTY_INLINE_DIFF;

  // Trim identical leading and trailing tokens before DP.
  let prefix = 0;
  const minLen = Math.min(oldTokens.length, newTokens.length);
  while (prefix < minLen && oldTokens[prefix]!.text === newTokens[prefix]!.text) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldTokens.length - prefix &&
    suffix < newTokens.length - prefix &&
    oldTokens[oldTokens.length - 1 - suffix]!.text ===
      newTokens[newTokens.length - 1 - suffix]!.text
  ) {
    suffix++;
  }

  const midOldStart = prefix;
  const midOldEnd = oldTokens.length - suffix;
  const midNewStart = prefix;
  const midNewEnd = newTokens.length - suffix;
  const midOldLen = midOldEnd - midOldStart;
  const midNewLen = midNewEnd - midNewStart;

  if (midOldLen === 0 && midNewLen === 0) return EMPTY_INLINE_DIFF;
  if (midOldLen * midNewLen > MAX_INLINE_DP_CELLS) return EMPTY_INLINE_DIFF;

  let matchedNonWs = 0;
  for (let i = 0; i < prefix; i++) {
    if (!oldTokens[i]!.isWs) matchedNonWs += oldTokens[i]!.text.length;
  }
  for (let i = 0; i < suffix; i++) {
    const tok = oldTokens[oldTokens.length - 1 - i]!;
    if (!tok.isWs) matchedNonWs += tok.text.length;
  }

  const oldChangedIndices: number[] = [];
  const newChangedIndices: number[] = [];

  if (midOldLen === 0) {
    for (let j = midNewStart; j < midNewEnd; j++) newChangedIndices.push(j);
  } else if (midNewLen === 0) {
    for (let i = midOldStart; i < midOldEnd; i++) oldChangedIndices.push(i);
  } else {
    // Suffix LCS DP table on the trimmed middle token runs.
    const width = midNewLen + 1;
    const dp = new Uint16Array((midOldLen + 1) * width);
    for (let i = midOldLen - 1; i >= 0; i--) {
      const aText = oldTokens[midOldStart + i]!.text;
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = midNewLen - 1; j >= 0; j--) {
        if (aText === newTokens[midNewStart + j]!.text) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < midOldLen || j < midNewLen) {
      if (
        i < midOldLen &&
        j < midNewLen &&
        oldTokens[midOldStart + i]!.text === newTokens[midNewStart + j]!.text
      ) {
        const tok = oldTokens[midOldStart + i]!;
        if (!tok.isWs) matchedNonWs += tok.text.length;
        i++;
        j++;
      } else if (
        i < midOldLen &&
        (j >= midNewLen || dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!)
      ) {
        oldChangedIndices.push(midOldStart + i);
        i++;
      } else {
        newChangedIndices.push(midNewStart + j);
        j++;
      }
    }
  }

  if (matchedNonWs / maxNonWs < MIN_INLINE_SIMILARITY) {
    return EMPTY_INLINE_DIFF;
  }

  return {
    oldSpans: mergeRanges(oldTokens, oldChangedIndices),
    newSpans: mergeRanges(newTokens, newChangedIndices),
  };
}

/**
 * Pairs adjacent `del` and `add` runs within a hunk's lines (1-to-1 up to `min(del.length, add.length)`)
 * and returns a lookup map from each modified `DiffLine` to its intra-line highlight ranges.
 */
export function computeHunkInlineDiffs(
  lines: readonly DiffLine[],
  target = new Map<DiffLine, readonly InlineDiffRange[]>(),
): Map<DiffLine, readonly InlineDiffRange[]> {
  let idx = 0;
  while (idx < lines.length) {
    if (lines[idx]!.kind !== "del") {
      idx++;
      continue;
    }
    const delRun: DiffLine[] = [];
    while (idx < lines.length && lines[idx]!.kind === "del") {
      delRun.push(lines[idx]!);
      idx++;
    }
    const addRun: DiffLine[] = [];
    while (idx < lines.length && lines[idx]!.kind === "add") {
      addRun.push(lines[idx]!);
      idx++;
    }
    const pairCount = Math.min(delRun.length, addRun.length);
    for (let k = 0; k < pairCount; k++) {
      const delLine = delRun[k]!;
      const addLine = addRun[k]!;
      const { oldSpans, newSpans } = computeInlineDiffRanges(delLine.text, addLine.text);
      if (oldSpans.length > 0) target.set(delLine, oldSpans);
      if (newSpans.length > 0) target.set(addLine, newSpans);
    }
  }
  return target;
}

/** Computes intra-line highlight ranges across all visible hunks into one lookup map. */
export function computeHunksInlineDiffs(
  diffHunks: readonly { lines: readonly DiffLine[] }[],
): Map<DiffLine, readonly InlineDiffRange[]> {
  const map = new Map<DiffLine, readonly InlineDiffRange[]>();
  for (const hunk of diffHunks) {
    computeHunkInlineDiffs(hunk.lines, map);
  }
  return map;
}

/**
 * Composes Shiki syntax tokens with intra-line diff ranges in O(T + R) time, splitting any
 * syntax token that crosses a range boundary and grouping each contiguous changed range into
 * a single `{ changed: true, tokens }` segment so syntax colors and `<mark>` highlights coexist cleanly.
 */
export function overlayInlineDiffOnTokens(
  text: string,
  tokens: readonly StyledTokenSlice[] | undefined,
  ranges: readonly InlineDiffRange[] | undefined,
): DiffTokenSegment[] {
  if (!text) return [];

  let normalizedTokens: readonly StyledTokenSlice[];
  if (tokens && tokens.length > 0) {
    let totalLen = 0;
    for (const tok of tokens) totalLen += tok.content.length;
    normalizedTokens = totalLen === text.length ? tokens : [{ content: text }];
  } else {
    normalizedTokens = [{ content: text }];
  }

  if (!ranges || ranges.length === 0) {
    return [{ changed: false, tokens: [...normalizedTokens] }];
  }

  // Normalize and clamp ranges so unsorted or overlapping inputs never drop or duplicate text.
  const ordered = ranges
    .map((r) => ({
      start: Math.max(0, Math.min(r.start, text.length)),
      end: Math.max(0, Math.min(r.end, text.length)),
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (ordered.length === 0) {
    return [{ changed: false, tokens: [...normalizedTokens] }];
  }

  const merged: InlineDiffRange[] = [];
  for (const r of ordered) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      if (r.end > prev.end) prev.end = r.end;
    } else {
      merged.push(r);
    }
  }

  const segments: DiffTokenSegment[] = [];
  let tokenIdx = 0;
  let tokenOffset = 0;
  let pos = 0;

  const consumeUntil = (targetPos: number): StyledTokenSlice[] => {
    const out: StyledTokenSlice[] = [];
    while (pos < targetPos && tokenIdx < normalizedTokens.length) {
      const tok = normalizedTokens[tokenIdx]!;
      const avail = tok.content.length - tokenOffset;
      const take = Math.min(avail, targetPos - pos);
      if (take > 0) {
        const content =
          tokenOffset === 0 && take === tok.content.length
            ? tok.content
            : tok.content.slice(tokenOffset, tokenOffset + take);
        out.push(tok.color ? { content, color: tok.color } : { content });
        pos += take;
        tokenOffset += take;
      }
      if (tokenOffset >= tok.content.length) {
        tokenIdx++;
        tokenOffset = 0;
      }
    }
    return out;
  };

  for (const range of merged) {
    if (range.start > pos) {
      const unchanged = consumeUntil(range.start);
      if (unchanged.length > 0) segments.push({ changed: false, tokens: unchanged });
    }
    if (range.end > pos) {
      const changed = consumeUntil(range.end);
      if (changed.length > 0) segments.push({ changed: true, tokens: changed });
    }
  }

  if (pos < text.length) {
    const tail = consumeUntil(text.length);
    if (tail.length > 0) segments.push({ changed: false, tokens: tail });
  }

  return segments;
}

/** Splits a normalized relative file path into crisp `basename` + subtle `parentDir` for headers. */
export function splitDiffDisplayPath(displayPath: string): {
  basename: string;
  parentDir: string;
} {
  const normalized = displayPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx < 0) {
    return { basename: normalized || displayPath, parentDir: "" };
  }
  return {
    basename: normalized.slice(slashIdx + 1) || normalized,
    parentDir: normalized.slice(0, slashIdx),
  };
}

/**
 * Canonical key for diff review comments shared by ChangesPanel, DiffBlock, and SessionComposer.
 */
export function diffReviewSessionKey(
  computerKey?: string,
  sessionId?: string,
  cwd?: string,
): string | undefined {
  if (computerKey && sessionId) return `${computerKey}:${sessionId}`;
  if (sessionId) return sessionId;
  if (cwd) return `cwd:${cwd}`;
  return undefined;
}

/**
 * Normalizes legacy `\n`-delimited session keys (`sessionKeyOf`) to the canonical `:` form
 * so every producer and consumer reads from the exact same review bucket.
 */
export function normalizeDiffReviewSessionKey(sessionKey: string): string {
  const newlineIdx = sessionKey.indexOf("\n");
  if (newlineIdx >= 0) {
    return `${sessionKey.slice(0, newlineIdx)}:${sessionKey.slice(newlineIdx + 1)}`;
  }
  return sessionKey;
}

/**
 * Strips the session `cwd` prefix (POSIX `/` or Windows `\`) so diff trees, card headers,
 * and line review comments share one canonical repo-relative POSIX path key.
 */
export function normalizeReviewPath(filePath: string, cwd?: string): string {
  if (!filePath) return filePath;
  const normPath = filePath.replace(/\\/g, "/");
  if (!cwd) return normPath.replace(/^\.\//, "");
  const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normCwd) return normPath.replace(/^\.\//, "");
  if (normPath === normCwd) {
    const idx = normPath.lastIndexOf("/");
    return idx >= 0 ? normPath.slice(idx + 1) : normPath;
  }
  const prefix = `${normCwd}/`;
  if (normPath.startsWith(prefix)) {
    return normPath.slice(prefix.length).replace(/^\/+/, "");
  }
  if (
    /^[a-zA-Z]:\//.test(normPath) &&
    /^[a-zA-Z]:\//.test(normCwd) &&
    normPath.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
  ) {
    return normPath.slice(prefix.length).replace(/^\/+/, "");
  }
  return normPath.replace(/^\.\//, "");
}

export interface DiffReviewComment {
  id: string;
  sessionKey: string;
  path: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
  excerpt: string;
  comment: string;
  createdAt: number;
}

interface DiffReviewState {
  bySession: Record<string, DiffReviewComment[]>;
  addComment(input: Omit<DiffReviewComment, "id" | "createdAt">): DiffReviewComment;
  updateComment(sessionKey: string, id: string, comment: string): void;
  removeComment(sessionKey: string, id: string): void;
  clearSession(sessionKey: string): void;
}

function createDiffReviewStore() {
  return createStore<DiffReviewState>((set) => ({
    bySession: {},
    addComment: (input) => {
      const canonicalKey = normalizeDiffReviewSessionKey(input.sessionKey);
      const entry: DiffReviewComment = {
        ...input,
        sessionKey: canonicalKey,
        path: normalizeReviewPath(input.path),
        id: crypto.randomUUID(),
        startLine: Math.min(input.startLine, input.endLine),
        endLine: Math.max(input.startLine, input.endLine),
        comment: input.comment.trim(),
        createdAt: Date.now(),
      };
      set((state) => ({
        bySession: {
          ...state.bySession,
          [canonicalKey]: [...(state.bySession[canonicalKey] ?? []), entry],
        },
      }));
      return entry;
    },
    updateComment: (sessionKey, id, comment) => {
      const canonicalKey = normalizeDiffReviewSessionKey(sessionKey);
      set((state) => {
        const list = state.bySession[canonicalKey];
        if (!list) return state;
        return {
          bySession: {
            ...state.bySession,
            [canonicalKey]: list.map((item) =>
              item.id === id ? { ...item, comment: comment.trim() } : item,
            ),
          },
        };
      });
    },
    removeComment: (sessionKey, id) => {
      const canonicalKey = normalizeDiffReviewSessionKey(sessionKey);
      set((state) => {
        const list = state.bySession[canonicalKey];
        if (!list) return state;
        return {
          bySession: {
            ...state.bySession,
            [canonicalKey]: list.filter((item) => item.id !== id),
          },
        };
      });
    },
    clearSession: (sessionKey) => {
      const canonicalKey = normalizeDiffReviewSessionKey(sessionKey);
      set((state) => {
        if (!(canonicalKey in state.bySession)) return state;
        const next = { ...state.bySession };
        delete next[canonicalKey];
        return { bySession: next };
      });
    },
  }));
}

export const diffReviewStore = createDiffReviewStore();

const EMPTY_COMMENTS: DiffReviewComment[] = [];

export function useDiffReviews(sessionKey: string | undefined): DiffReviewComment[] {
  const canonicalKey = sessionKey ? normalizeDiffReviewSessionKey(sessionKey) : undefined;
  return useStore(diffReviewStore, (state) =>
    canonicalKey ? (state.bySession[canonicalKey] ?? EMPTY_COMMENTS) : EMPTY_COMMENTS,
  );
}

/** Formats queued line-level diff review comments into an explicit structured prompt for the Agent. */
export function formatDiffReviewPrompt(comments: readonly DiffReviewComment[]): string {
  if (comments.length === 0) return "";
  const sections = comments.map((entry, idx) => {
    const range =
      entry.startLine === entry.endLine
        ? `L${entry.startLine}`
        : `L${entry.startLine}-L${entry.endLine}`;
    const sideLabel = entry.side === "old" ? "removed" : "updated";
    const snippet = entry.excerpt.trim()
      ? `\n\`\`\`\n${entry.excerpt.replace(/\n$/, "")}\n\`\`\``
      : "";
    return `### ${idx + 1}. \`${entry.path}\` (${range}, ${sideLabel})${snippet}\n${entry.comment}`;
  });
  return `Please address the following code review comments:\n\n${sections.join("\n\n")}`;
}
