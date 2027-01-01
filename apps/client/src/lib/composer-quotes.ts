import { createStore } from "zustand/vanilla";

export interface ComposerQuoteItem {
  id: string;
  text: string;
  source?: string;
}

const MAX_QUOTE_CHARS = 2400;
const MAX_QUOTES_PER_DRAFT = 6;
const KEPT_QUOTE_KEYS = 30;
const EMPTY_QUOTES: ComposerQuoteItem[] = [];

interface QuotesStorage {
  load(): Record<string, ComposerQuoteItem[]>;
  save(entries: Record<string, ComposerQuoteItem[]>): void;
}

type QuotesChange =
  | ComposerQuoteItem[]
  | ((current: ComposerQuoteItem[]) => ComposerQuoteItem[]);

function sanitizeQuotes(raw: unknown): ComposerQuoteItem[] {
  if (!Array.isArray(raw)) return EMPTY_QUOTES;
  const out: ComposerQuoteItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Partial<ComposerQuoteItem>;
    if (typeof item.id !== "string" || !item.id.trim()) continue;
    if (typeof item.text !== "string" || !item.text.trim()) continue;
    out.push({
      id: item.id,
      text: item.text,
      ...(typeof item.source === "string" && item.source.trim() ? { source: item.source.trim() } : {}),
    });
    if (out.length >= MAX_QUOTES_PER_DRAFT) break;
  }
  return out.length > 0 ? out : EMPTY_QUOTES;
}

let fallbackSeq = 0;
function defaultMintId(): string {
  fallbackSeq += 1;
  return `quote-${Date.now()}-${fallbackSeq}`;
}

export function createComposerQuotes(storage?: QuotesStorage, mintId: () => string = defaultMintId) {
  const initial: Record<string, ComposerQuoteItem[]> = {};
  try {
    for (const [key, list] of Object.entries(storage?.load() ?? {})) {
      const clean = sanitizeQuotes(list);
      if (clean.length > 0) initial[key] = clean;
    }
  } catch {
    // Missing or unreadable storage starts empty.
  }

  const persist = (entries: Record<string, ComposerQuoteItem[]>) => {
    if (!storage) return;
    try {
      const kept = Object.entries(entries)
        .filter(([, list]) => list.length > 0)
        .slice(-KEPT_QUOTE_KEYS);
      storage.save(Object.fromEntries(kept));
    } catch {
      // Storage errors must never block quoting or sending.
    }
  };

  return createStore<{
    entries: Record<string, ComposerQuoteItem[]>;
    changedKey?: string;
    read: (key: string) => ComposerQuoteItem[];
    add: (key: string, rawText: string, source?: string) => ComposerQuoteItem | undefined;
    remove: (key: string, id: string) => void;
    update: (key: string, change: QuotesChange) => void;
    clear: (key: string) => void;
  }>((set, get) => ({
    entries: initial,
    read: (key) => get().entries[key] ?? EMPTY_QUOTES,
    update: (key, change) => {
      const current = get().read(key);
      const nextRaw = typeof change === "function" ? change(current) : change;
      const next = nextRaw.length > 0 ? nextRaw.slice(0, MAX_QUOTES_PER_DRAFT) : EMPTY_QUOTES;
      if (next === current) return;
      const entries = { ...get().entries };
      delete entries[key];
      if (next.length > 0) entries[key] = next;
      set({ entries, changedKey: key });
      persist(entries);
    },
    add: (key, rawText, source) => {
      const normalized = rawText.replace(/\r\n?/g, "\n").trim();
      if (!normalized) return undefined;
      const text =
        normalized.length > MAX_QUOTE_CHARS
          ? `${normalized.slice(0, MAX_QUOTE_CHARS)}…`
          : normalized;
      const existing = get().read(key);
      const duplicate = existing.find((item) => item.text === text);
      if (duplicate) return duplicate;
      const created: ComposerQuoteItem = {
        id: mintId(),
        text,
        ...(source?.trim() ? { source: source.trim() } : {}),
      };
      get().update(key, [...existing, created]);
      return created;
    },
    remove: (key, id) => {
      get().update(key, (current) => current.filter((item) => item.id !== id));
    },
    clear: (key) => get().update(key, EMPTY_QUOTES),
  }));
}

/** Formats one text snippet as a canonical Markdown blockquote (`> ...`). */
export function formatQuoteMarkdown(text: string): string {
  const cleaned = text.replace(/\r\n?/g, "\n").trim();
  if (!cleaned) return "";
  return cleaned
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * Serializes attached quote cards + free-form reply text into standard Markdown
 * so the agent receives canonical `> ` blockquotes without changing the wire protocol.
 */
export function composeTextWithQuotes(
  quotes: readonly ComposerQuoteItem[],
  text: string,
): string {
  const formatted = quotes
    .map((item) => formatQuoteMarkdown(item.text))
    .filter(Boolean)
    .join("\n\n");
  if (!formatted) return text;
  if (!text.trim()) return formatted;
  return `${formatted}\n\n${text}`;
}

/**
 * Splits a sent user message into leading Markdown blockquote blocks (`> ...`) and the
 * remaining message body so sent bubbles render quotes as compact neutral cards.
 */
export function parseQuotedUserMessage(rawText: string): {
  quotes: string[];
  body: string;
} {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  if (!normalized.trimStart().startsWith(">")) {
    return { quotes: [], body: rawText };
  }
  const lines = normalized.split("\n");
  const quotes: string[] = [];
  let index = 0;

  while (index < lines.length && lines[index]!.trim() === "") index += 1;

  while (index < lines.length && /^\s*>/.test(lines[index]!)) {
    const block: string[] = [];
    while (index < lines.length && /^\s*>/.test(lines[index]!)) {
      block.push(lines[index]!.replace(/^\s*>\s?/, ""));
      index += 1;
    }
    const joined = block.join("\n").trim();
    if (joined) quotes.push(joined);

    // Skip blank lines between consecutive leading quote blocks or before body text.
    let nextNonBlank = index;
    while (nextNonBlank < lines.length && lines[nextNonBlank]!.trim() === "") {
      nextNonBlank += 1;
    }
    index = nextNonBlank;
  }

  if (quotes.length === 0) return { quotes: [], body: rawText };
  const body = lines.slice(index).join("\n").trim();
  return { quotes, body };
}
