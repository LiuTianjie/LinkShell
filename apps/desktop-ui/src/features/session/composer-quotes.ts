import { useCallback } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { readLocal, saveLocal, subscribeStorageReady } from "@/core";
import { quoteMarkdown } from "../inspector/side-chat-store";

export interface ComposerQuoteItem {
  id: string;
  text: string;
  source?: string;
}

const EMPTY_QUOTES: ComposerQuoteItem[] = [];
const storedQuotesCache = new Map<string, ComposerQuoteItem[]>();

function quotesStorageKey(key: string): string {
  return `${key}:quotes`;
}

function readStoredQuotes(key: string): ComposerQuoteItem[] {
  const cached = storedQuotesCache.get(key);
  if (cached) return cached;
  const raw = readLocal<unknown>(quotesStorageKey(key), EMPTY_QUOTES);
  if (!Array.isArray(raw) || raw.length === 0) {
    storedQuotesCache.set(key, EMPTY_QUOTES);
    return EMPTY_QUOTES;
  }
  const valid = raw.filter(
    (item): item is ComposerQuoteItem =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ComposerQuoteItem).id === "string" &&
      typeof (item as ComposerQuoteItem).text === "string" &&
      Boolean((item as ComposerQuoteItem).text.trim()),
  );
  const result = valid.length > 0 ? valid : EMPTY_QUOTES;
  storedQuotesCache.set(key, result);
  return result;
}

type QuotesChange =
  | ComposerQuoteItem[]
  | ((current: ComposerQuoteItem[]) => ComposerQuoteItem[]);

/**
 * Per-draft structured quoted snippets rendered as cards inside the composer
 * and serialized as standard Markdown blockquotes (`> ...`) on submit.
 */
export const composerQuotes = createStore<{
  entries: Record<string, ComposerQuoteItem[]>;
  read: (key: string) => ComposerQuoteItem[];
  add: (key: string, text: string, source?: string) => ComposerQuoteItem | undefined;
  remove: (key: string, id: string) => void;
  update: (key: string, change: QuotesChange) => void;
  clear: (key: string) => void;
  resetCache: () => void;
}>((set, get) => ({
  entries: {},
  read: (key) => get().entries[key] ?? readStoredQuotes(key),
  update: (key, change) => {
    const current = get().read(key);
    const nextRaw = typeof change === "function" ? change(current) : change;
    const next = nextRaw.length > 0 ? nextRaw : EMPTY_QUOTES;
    if (next === current) return;
    storedQuotesCache.set(key, next);
    set((state) => ({ entries: { ...state.entries, [key]: next } }));
    try {
      saveLocal(quotesStorageKey(key), next.length > 0 ? next : undefined);
    } catch {
      // Storage quota must never block quoting or sending.
    }
  },
  add: (key, rawText, source) => {
    const text = rawText.replace(/\r\n?/g, "\n").trim();
    if (!text) return undefined;
    const existing = get().read(key);
    const duplicate = existing.find((item) => item.text === text);
    if (duplicate) return duplicate;
    const created: ComposerQuoteItem = {
      id: crypto.randomUUID(),
      text,
      ...(source ? { source } : {}),
    };
    get().update(key, [...existing, created]);
    return created;
  },
  remove: (key, id) => {
    get().update(key, (current) => current.filter((item) => item.id !== id));
  },
  clear: (key) => get().update(key, EMPTY_QUOTES),
  resetCache: () => {
    storedQuotesCache.clear();
    set({ entries: {} });
  },
}));

subscribeStorageReady(() => {
  composerQuotes.getState().resetCache();
});

export function useComposerQuotes(key: string) {
  const quotes = useStore(composerQuotes, (state) => state.read(key));
  const addQuote = useCallback(
    (text: string, source?: string) => composerQuotes.getState().add(key, text, source),
    [key],
  );
  const removeQuote = useCallback(
    (id: string) => composerQuotes.getState().remove(key, id),
    [key],
  );
  const setQuotes = useCallback(
    (change: QuotesChange) => composerQuotes.getState().update(key, change),
    [key],
  );
  const clearQuotes = useCallback(
    () => composerQuotes.getState().clear(key),
    [key],
  );
  return { quotes, addQuote, removeQuote, setQuotes, clearQuotes };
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
    .map((item) => quoteMarkdown(item.text))
    .filter(Boolean)
    .join("\n\n");
  if (!formatted) return text;
  if (!text.trim()) return formatted;
  return `${formatted}\n\n${text}`;
}
