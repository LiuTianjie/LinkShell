import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { normalizeMarkdownForDisplay, normalizeMathDelimiters } from "@linkshell/client-core";
import {
  grammarFor,
  grammarForPath,
  tokenizeInProcess,
  type HighlightToken,
} from "./shiki-grammars";
import type { ShikiWorkerRequest, ShikiWorkerResponse } from "./shiki-worker";
import { isWindowVisible } from "./window-visibility";

export { grammarForPath, type HighlightToken };

const MAX_HIGHLIGHT_CHARS = 60_000;
const MAX_HIGHLIGHT_LINES = 2_000;

function worthHighlighting(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return false;
  let lines = 1;
  for (let at = code.indexOf("\n"); at !== -1; at = code.indexOf("\n", at + 1)) {
    if (++lines > MAX_HIGHLIGHT_LINES) return false;
  }
  return true;
}

const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

let shikiWorker: Worker | null | undefined;
let workerNextId = 1;
const workerPending = new Map<
  number,
  { resolve: (tokens: HighlightToken[][]) => void; reject: (err: Error) => void }
>();

function getShikiWorker(): Worker | null {
  if (shikiWorker !== undefined) return shikiWorker;
  if (typeof Worker !== "function" || typeof window === "undefined") {
    shikiWorker = null;
    return null;
  }
  try {
    const worker = new Worker(new URL("./shiki-worker.ts", import.meta.url), {
      type: "module",
    });
    worker.addEventListener("message", (event: MessageEvent<ShikiWorkerResponse>) => {
      const { id, tokens, error } = event.data;
      const entry = workerPending.get(id);
      if (!entry) return;
      workerPending.delete(id);
      if (tokens) entry.resolve(tokens);
      else entry.reject(new Error(error ?? "Shiki worker error"));
    });
    worker.addEventListener("error", () => {
      // Fall back cleanly to in-process highlighting if worker fails to boot (e.g. strict CSP).
      shikiWorker = null;
      worker.terminate();
      for (const [, entry] of workerPending) {
        entry.reject(new Error("Shiki worker unavailable"));
      }
      workerPending.clear();
    });
    shikiWorker = worker;
  } catch {
    shikiWorker = null;
  }
  return shikiWorker;
}

async function tokenize(code: string, language: string): Promise<HighlightToken[][]> {
  const worker = getShikiWorker();
  if (worker) {
    try {
      return await new Promise<HighlightToken[][]>((resolve, reject) => {
        const id = workerNextId++;
        workerPending.set(id, { resolve, reject });
        const request: ShikiWorkerRequest = { id, code, language };
        worker.postMessage(request);
      });
    } catch {
      // Worker failed mid-flight: fall through to in-process tokenizer.
    }
  }
  return tokenizeInProcess(code, language);
}

const tokenCache = new Map<string, HighlightToken[][]>();
const inFlightTokens = new Map<string, Promise<HighlightToken[][]>>();
const TOKEN_CACHE_LIMIT = 240;

function rememberTokens(key: string, tokens: HighlightToken[][]): void {
  tokenCache.delete(key);
  tokenCache.set(key, tokens);
  if (tokenCache.size > TOKEN_CACHE_LIMIT) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
}

export function clearHighlightCacheForTests(): void {
  tokenCache.clear();
  inFlightTokens.clear();
}

const waitForIdle = () =>
  new Promise<void>((resolve) => {
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(() => resolve(), { timeout: 250 });
    } else {
      setTimeout(resolve, 16);
    }
  });

function requestTokens(key: string, code: string, grammar: string): Promise<HighlightToken[][]> {
  const cached = tokenCache.get(key);
  if (cached) return Promise.resolve(cached);
  let pending = inFlightTokens.get(key);
  if (!pending) {
    pending = (getShikiWorker() ? tokenize(code, grammar) : waitForIdle().then(() => tokenize(code, grammar)))
      .then((tokens) => {
        rememberTokens(key, tokens);
        return tokens;
      })
      .finally(() => {
        inFlightTokens.delete(key);
      });
    inFlightTokens.set(key, pending);
  }
  return pending;
}

export function useHighlight(
  code: string,
  language: string | undefined,
  enabled = true,
): HighlightToken[][] | undefined {
  const grammar = grammarFor(language);
  // One key string per (grammar, code): building it, and hashing it for the cache lookup, is
  // O(length), and a multi-MB file re-renders on every scroll commit and keystroke.
  const key = useMemo(
    () => (enabled && grammar ? `${grammar}\0${code}` : undefined),
    [code, enabled, grammar],
  );
  const [result, setResult] = useState<{ key: string; tokens: HighlightToken[][] }>();

  useEffect(() => {
    if (!key || !grammar || tokenCache.has(key) || !worthHighlighting(code)) return;
    let alive = true;
    void requestTokens(key, code, grammar)
      .then((tokens) => {
        if (alive) setResult({ key, tokens });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [code, grammar, key]);

  if (!key) return undefined;
  return result?.key === key ? result.tokens : tokenCache.get(key);
}

export function renderHighlightedTokens(lines: HighlightToken[][]): ReactNode {
  return lines.map((line, lineIndex) => (
    <span key={lineIndex}>
      {line.map((token, tokenIndex) =>
        token.color ? (
          <span key={tokenIndex} style={{ color: token.color }}>
            {token.content}
          </span>
        ) : (
          token.content
        ),
      )}
      {lineIndex < lines.length - 1 ? "\n" : null}
    </span>
  ));
}

interface HighlightedCodeBlockProps {
  code: string;
  language?: string;
  streaming?: boolean;
  className?: string;
}

export function HighlightedCodeBlock({
  code,
  language,
  streaming = false,
  className,
}: HighlightedCodeBlockProps) {
  const tokens = useHighlight(code, language, !streaming);
  return (
    <pre className={className} tabIndex={0}>
      <code>{tokens ? renderHighlightedTokens(tokens) : code}</code>
    </pre>
  );
}

/**
 * Smooth backlog-following text release buffer, so streamed text reveals at an even pace.
 * Times are measured in seconds.
 */
export class SmoothRelease {
  private rate = 1;
  private shown: number;
  private target: number;
  private lastArrival?: number;
  private lastDrain?: number;
  private carry = 0;

  constructor(length: number, private readonly floor = 10) {
    this.shown = length;
    this.target = length;
  }

  get length(): number {
    return this.shown;
  }

  get pending(): boolean {
    return this.shown < this.target;
  }

  arrive(length: number, now: number): void {
    if (length < this.target) {
      this.reset(length);
      return;
    }
    const added = length - this.target;
    this.target = length;
    if (added <= 0) return;
    this.rate =
      this.lastArrival === undefined
        ? added
        : Math.max(
            1,
            0.1 * (added / Math.max(now - this.lastArrival, this.floor)) + 0.9 * this.rate,
          );
    this.lastArrival = now;
  }

  drain(now: number): number {
    const elapsed = this.lastDrain === undefined ? 0 : now - this.lastDrain;
    this.lastDrain = now;
    const backlog = this.target - this.shown;
    for (let step = 0; step < (elapsed + this.carry) / 0.05; step++) {
      if (backlog && backlog < this.rate * 1.5) this.rate = (backlog + this.rate * 1.5) / 2;
      if (backlog > this.rate / 1.2) this.rate = (backlog + this.rate / 1.2) / 2;
    }
    this.rate = Math.max(1, this.rate);
    const amount = elapsed * this.rate + this.carry;
    const whole = Math.floor(amount);
    this.carry = amount - whole;
    if (whole >= 1) this.shown = Math.min(this.shown + whole, this.target);
    if (this.shown === this.target) {
      this.lastDrain = undefined;
      this.carry = 0;
    }
    return this.shown;
  }

  flush(): number {
    this.shown = this.target;
    this.lastDrain = undefined;
    this.carry = 0;
    return this.shown;
  }

  private reset(length: number): void {
    this.rate = 1;
    this.carry = 0;
    this.lastArrival = undefined;
    this.lastDrain = undefined;
    this.target = length;
    this.shown = length;
  }
}

function safeUtf16SliceEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.max(0, Math.min(end, text.length));
  const code = text.charCodeAt(end);
  return code >= 0xdc00 && code <= 0xdfff ? end + 1 : end;
}

const nowSeconds = () => nowMs() / 1000;
// A hidden Electron window keeps `document.hidden` false: ask the window too, so text is not paced out to no one.
const isDocHidden = () => !isWindowVisible() || (typeof document !== "undefined" && document.hidden);

function useSmoothLength(text: string, streaming: boolean): number {
  const release = useRef<SmoothRelease | null>(null);
  release.current ??= new SmoothRelease(text.length);
  const [, publish] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frame = useRef(0);
  const wasStreaming = useRef(streaming);

  useLayoutEffect(() => {
    const buffer = release.current!;
    const resuming = streaming && !wasStreaming.current;
    wasStreaming.current = streaming;
    buffer.arrive(text.length, nowSeconds());
    if (!streaming || isDocHidden() || resuming) {
      const before = buffer.length;
      buffer.flush();
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
      if (frame.current && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frame.current);
      }
      frame.current = 0;
      if (streaming && buffer.length !== before) publish((value) => value + 1);
      return;
    }
    const tick = () => {
      timer.current = undefined;
      const before = buffer.length;
      const after = isDocHidden() ? buffer.flush() : buffer.drain(nowSeconds());
      if (after !== before && !frame.current) {
        if (typeof requestAnimationFrame === "function") {
          frame.current = requestAnimationFrame(() => {
            frame.current = 0;
            publish((value) => value + 1);
          });
        } else {
          publish((value) => value + 1);
        }
      }
      // Smooth 30 Hz release cadence (33 ms); only ease to 60 ms when the active tail block itself is large (>4 KB),
      // because completed blocks above the tail are memoized and never re-parsed.
      const tailBreak = text.lastIndexOf("\n\n");
      const tailLength = tailBreak >= 0 ? text.length - tailBreak : text.length;
      if (buffer.pending) timer.current = setTimeout(tick, tailLength > 4000 ? 60 : 33);
    };
    if (timer.current === undefined) tick();
  }, [text, streaming]);

  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      if (frame.current && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frame.current);
      }
    },
    [],
  );

  if (!streaming) return text.length;
  return safeUtf16SliceEnd(text, release.current.length);
}

export function useSmoothText(text: string, streaming: boolean): string {
  const shownEnd = useSmoothLength(text, streaming);
  if (!streaming || shownEnd >= text.length) return text;
  return text.slice(0, shownEnd);
}

const JOINED_BLOCK_LINE_RE =
  /^(\s{2,}|\t|\s{0,3}([-*+]|\d{1,9}[.)])(\s|$)|\s{0,3}>|\s*\|)/;
const LINK_REF_DEF_RE = /^ {0,3}\[[^\]]+\]:\s*\S/m;

function isEscapedAt(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * Finds the furthest top-level blank-line block separator in `tail` that is permanently closed:
 * outside any code fence or display math block, neither `before` nor `after` is a list/quote/table
 * continuation, and `after` has already completed its own `\n` so no future streamed token can
 * retroactively join `after` onto the preceding block.
 */
function findFrozenMarkdownBoundary(
  tail: string,
): { cutOffset: number; guardOffset: number } | null {
  if (!tail.includes("\n\n") && !/\n[ \t\r]+\n/.test(tail)) return null;
  const lines: { text: string; endOffset: number }[] = [];
  let pos = 0;
  while (pos <= tail.length) {
    const nl = tail.indexOf("\n", pos);
    if (nl === -1) {
      lines.push({ text: tail.slice(pos), endOffset: tail.length });
      break;
    }
    lines.push({ text: tail.slice(pos, nl), endOffset: nl + 1 });
    pos = nl + 1;
    if (pos === tail.length) {
      lines.push({ text: "", endOffset: tail.length });
      break;
    }
  }

  let fence: { char: string; length: number } | undefined;
  let mathBlock: "$$" | "\\[" | undefined;
  let beforeLine: string | undefined;
  let cutOffset = 0;
  let guardOffset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.text;
    const trimmed = line.trim();

    if (!mathBlock) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) {
          fence = { char: marker[0]!, length: marker.length };
        } else if (
          marker[0] === fence.char &&
          marker.length >= fence.length &&
          /^ {0,3}[`~]+\s*$/.test(line)
        ) {
          fence = undefined;
        }
      }
    }

    if (!fence) {
      if (!mathBlock) {
        if (
          trimmed === "$$" ||
          (trimmed.startsWith("$$") &&
            !(
              trimmed.endsWith("$$") &&
              trimmed.length > 4 &&
              !isEscapedAt(trimmed, trimmed.length - 2)
            ) &&
            !trimmed.slice(2).includes("$$"))
        ) {
          mathBlock = "$$";
        } else if (trimmed.startsWith("\\[")) {
          const closeIdx = trimmed.indexOf("\\]", 2);
          if (closeIdx < 0 || isEscapedAt(trimmed, closeIdx)) {
            mathBlock = "\\[";
          }
        }
      } else if (
        mathBlock === "$$" &&
        (trimmed === "$$" || (trimmed.endsWith("$$") && !isEscapedAt(trimmed, trimmed.length - 2)))
      ) {
        mathBlock = undefined;
      } else if (mathBlock === "\\[") {
        const closeIdx = line.indexOf("\\]");
        if (closeIdx >= 0 && !isEscapedAt(line, closeIdx)) {
          mathBlock = undefined;
        }
      }
    }

    if (trimmed !== "") {
      beforeLine = line;
      continue;
    }

    if (fence || mathBlock || i === lines.length - 1 || !beforeLine) continue;
    if (JOINED_BLOCK_LINE_RE.test(beforeLine)) continue;

    let afterIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j]!.text.trim() !== "") {
        afterIdx = j;
        break;
      }
    }
    if (afterIdx < 0 || afterIdx >= lines.length - 1) continue;
    if (JOINED_BLOCK_LINE_RE.test(lines[afterIdx]!.text)) continue;

    cutOffset = lines[i]!.endOffset;
    guardOffset = lines[afterIdx]!.endOffset;
    beforeLine = undefined;
  }

  return cutOffset > 0 ? { cutOffset, guardOffset } : null;
}

function normalizeDisplayAndMath(raw: string): string {
  const display = normalizeMarkdownForDisplay(raw);
  if (!display.includes("$") && !display.includes("\\")) return display;
  return normalizeMathDelimiters(display);
}

interface FrozenStreamingMarkdownCache {
  rawSource: string;
  guardText: string;
  frozenEnd: number;
  frozenBlocks: string[];
  frozenHasMath: boolean;
  hasLinkDefs: boolean;
  lastShownEnd: number;
  lastBlocks: string[];
  lastHasMath: boolean;
}

/**
 * Freezes completed top-level Markdown blocks while streaming at 30 Hz so display normalization,
 * math delimiter scanning, and `markdownBlocks` splitting run ONLY on the active trailing block
 * instead of re-processing 40 KB+ of completed prose/code on every smooth-release tick.
 */
export function useStreamingMarkdownBlocks(
  text: string,
  streaming: boolean,
): { blocks: string[]; hasMath: boolean; empty: boolean } {
  const shownEnd = useSmoothLength(text, streaming);
  const cacheRef = useRef<FrozenStreamingMarkdownCache>({
    rawSource: "",
    guardText: "",
    frozenEnd: 0,
    frozenBlocks: [],
    frozenHasMath: false,
    hasLinkDefs: false,
    lastShownEnd: -1,
    lastBlocks: [],
    lastHasMath: false,
  });

  return useMemo(() => {
    if (shownEnd <= 0 || !text) {
      return { blocks: [], hasMath: false, empty: true };
    }
    const cache = cacheRef.current;

    if (
      cache.frozenEnd > 0 &&
      (shownEnd < cache.guardText.length ||
        (cache.rawSource !== text &&
          (text.length < cache.guardText.length || !text.startsWith(cache.guardText))))
    ) {
      cache.rawSource = "";
      cache.guardText = "";
      cache.frozenEnd = 0;
      cache.frozenBlocks = [];
      cache.frozenHasMath = false;
      cache.hasLinkDefs = false;
      cache.lastShownEnd = -1;
    }

    if (cache.rawSource === text && cache.lastShownEnd === shownEnd) {
      return { blocks: cache.lastBlocks, hasMath: cache.lastHasMath, empty: false };
    }
    cache.rawSource = text;

    if (!cache.hasLinkDefs) {
      const tailRaw = text.slice(cache.frozenEnd, shownEnd);
      if (LINK_REF_DEF_RE.test(tailRaw)) {
        cache.hasLinkDefs = true;
      } else {
        const boundary = findFrozenMarkdownBoundary(tailRaw);
        let activeTailRaw = tailRaw;
        if (boundary) {
          const newlyCompletedRaw = tailRaw.slice(0, boundary.cutOffset);
          const normCompleted = normalizeDisplayAndMath(newlyCompletedRaw);
          const newBlocks = markdownBlocksRaw(normCompleted);
          for (const b of newBlocks) {
            cache.frozenBlocks.push(b);
            if (!cache.frozenHasMath && b.includes("$$")) cache.frozenHasMath = true;
          }
          const nextFrozenEnd = cache.frozenEnd + boundary.cutOffset;
          const nextGuardEnd = cache.frozenEnd + boundary.guardOffset;
          cache.frozenEnd = nextFrozenEnd;
          cache.guardText = text.slice(0, nextGuardEnd);
          activeTailRaw = tailRaw.slice(boundary.cutOffset);
        }
        const normTail = activeTailRaw ? normalizeDisplayAndMath(activeTailRaw) : "";
        const tailBlocks = normTail ? markdownBlocksRaw(normTail) : [];
        const tailHasMath = tailBlocks.some((b) => b.includes("$$"));
        const blocks =
          cache.frozenBlocks.length === 0
            ? tailBlocks
            : tailBlocks.length === 0
              ? cache.frozenBlocks.slice()
              : [...cache.frozenBlocks, ...tailBlocks];
        const hasMath = cache.frozenHasMath || tailHasMath;
        cache.lastShownEnd = shownEnd;
        cache.lastBlocks = blocks;
        cache.lastHasMath = hasMath;
        return { blocks, hasMath, empty: false };
      }
    }

    const fullShown = shownEnd >= text.length ? text : text.slice(0, shownEnd);
    const normalized = normalizeDisplayAndMath(fullShown);
    const blocks = markdownBlocksRaw(normalized);
    const hasMath = normalized.includes("$$");
    cache.lastShownEnd = shownEnd;
    cache.lastBlocks = blocks;
    cache.lastHasMath = hasMath;
    return { blocks, hasMath, empty: false };
  }, [shownEnd, text]);
}

let lastBlocksCache: {
  guardText: string;
  frozenEnd: number;
  frozenBlocks: string[];
} | null = null;

/**
 * Splits Markdown at top-level blank-line boundaries outside fences/lists/quotes/tables so
 * completed blocks keep stable React subtree memoization while only the tail block reparses.
 * Link reference definitions (`[id]: url`) are extracted and appended only to blocks referencing them
 * so a single link definition never collapses an entire long message into one re-parsed block.
 */
export function markdownBlocks(text: string): string[] {
  if (!text) return [];
  if (!/^ {0,3}\[[^\]]+\]:/m.test(text)) {
    const prev = lastBlocksCache;
    let frozenEnd = 0;
    let frozenBlocks: string[] = [];
    if (prev && text.length >= prev.guardText.length && text.startsWith(prev.guardText)) {
      frozenEnd = prev.frozenEnd;
      frozenBlocks = prev.frozenBlocks;
    }
    const tail = frozenEnd > 0 ? text.slice(frozenEnd) : text;
    const boundary = findFrozenMarkdownBoundary(tail);
    let activeTail = tail;
    if (boundary) {
      const addedBlocks = markdownBlocksRaw(tail.slice(0, boundary.cutOffset));
      frozenBlocks = frozenBlocks.length > 0 ? [...frozenBlocks, ...addedBlocks] : addedBlocks;
      const nextGuardEnd = frozenEnd + boundary.guardOffset;
      frozenEnd += boundary.cutOffset;
      activeTail = tail.slice(boundary.cutOffset);
      lastBlocksCache = { guardText: text.slice(0, nextGuardEnd), frozenEnd, frozenBlocks };
    }
    const tailBlocks = activeTail ? markdownBlocksRaw(activeTail) : [];
    return frozenBlocks.length === 0
      ? tailBlocks
      : tailBlocks.length === 0
        ? frozenBlocks.slice()
        : [...frozenBlocks, ...tailBlocks];
  }
  return markdownBlocksRaw(text);
}

function markdownBlocksRaw(text: string): string[] {
  const linkDefs: string[] = [];
  let source = text;
  if (/^ {0,3}\[[^\]]+\]:/m.test(text)) {
    const rawLines = text.split("\n");
    const kept: string[] = [];
    let inFence: { char: string; length: number } | undefined;
    for (const line of rawLines) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!inFence) inFence = { char: marker[0]!, length: marker.length };
        else if (
          marker[0] === inFence.char &&
          marker.length >= inFence.length &&
          /^ {0,3}[`~]+\s*$/.test(line)
        ) {
          inFence = undefined;
        }
      }
      if (!inFence && /^ {0,3}\[[^\]]+\]:\s*\S/.test(line)) {
        linkDefs.push(line);
      } else {
        kept.push(line);
      }
    }
    if (linkDefs.length > 0) {
      source = kept.join("\n");
    }
  }
  const lines = source.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: { char: string; length: number } | undefined;
  let mathBlock: "$$" | "\\[" | undefined;
  const joined = (line: string | undefined) =>
    Boolean(
      line &&
        /^(\s{2,}|\t|\s{0,3}([-*+]|\d{1,9}[.)])(\s|$)|\s{0,3}>|\s*\|)/.test(line),
    );
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (!mathBlock) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = { char: marker[0]!, length: marker.length };
        else if (
          marker[0] === fence.char &&
          marker.length >= fence.length &&
          /^ {0,3}[`~]+\s*$/.test(line)
        ) {
          fence = undefined;
        }
      }
    }
    if (!fence) {
      if (!mathBlock) {
        if (trimmed === "$$" || (trimmed.startsWith("$$") && !trimmed.slice(2).includes("$$"))) {
          mathBlock = "$$";
        } else if (trimmed.startsWith("\\[") && !trimmed.includes("\\]")) {
          mathBlock = "\\[";
        }
      } else if (mathBlock === "$$" && (trimmed === "$$" || trimmed.endsWith("$$"))) {
        mathBlock = undefined;
      } else if (mathBlock === "\\[" && trimmed.includes("\\]")) {
        mathBlock = undefined;
      }
    }
    current.push(line);
    if (fence || mathBlock || line.trim() !== "" || index === lines.length - 1) continue;
    let before: string | undefined;
    for (let i = current.length - 1; i >= 0; i--) {
      if (current[i]!.trim() !== "") {
        before = current[i];
        break;
      }
    }
    let after: string | undefined;
    for (let i = index + 1; i < lines.length; i++) {
      if (lines[i]!.trim() !== "") {
        after = lines[i];
        break;
      }
    }
    if (!before || !after || joined(before) || joined(after)) continue;
    blocks.push(`${current.join("\n")}\n`);
    current = [];
  }
  if (current.length) blocks.push(current.join("\n"));
  const filtered = blocks.filter((block) => block !== "");
  if (linkDefs.length === 0) return filtered;
  const suffix = `\n\n${linkDefs.join("\n")}`;
  return filtered.map((block) => (block.includes("[") ? `${block}${suffix}` : block));
}
