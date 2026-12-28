import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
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

export function useSmoothText(text: string, streaming: boolean): string {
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

  if (!streaming) return text;
  return text.slice(0, safeUtf16SliceEnd(text, release.current.length));
}

/**
 * Splits Markdown at top-level blank-line boundaries outside fences/lists/quotes/tables so
 * completed blocks keep stable React subtree memoization while only the tail block reparses.
 * Link reference definitions (`[id]: url`) are extracted and appended only to blocks referencing them
 * so a single link definition never collapses an entire long message into one re-parsed block.
 */
export function markdownBlocks(text: string): string[] {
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
