import { randomUUID } from "expo-crypto";
import Storage from "@/lib/storage";
import { useCallback, useSyncExternalStore, type SetStateAction } from "react";
import { useStore } from "zustand";
import { useConnection } from "./client";
import { composerDraftKey, createComposerDrafts, EMPTY_DRAFT, type DraftAttachment } from "./composer-drafts";
import { createComposerQuotes, type ComposerQuoteItem } from "./composer-quotes";

const DRAFTS_KEY = "composer.drafts.v1";
const QUOTES_KEY = "composer.quotes.v1";

const drafts = createComposerDrafts({
  load() {
    const raw = Storage.getItemSync(DRAFTS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  },
  save(texts) {
    if (Object.keys(texts).length) Storage.setItemSync(DRAFTS_KEY, JSON.stringify(texts));
    else Storage.removeItemSync(DRAFTS_KEY);
  },
});

const quotes = createComposerQuotes(
  {
    load() {
      const raw = Storage.getItemSync(QUOTES_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? (parsed as Record<string, ComposerQuoteItem[]>) : {};
    },
    save(entries) {
      if (Object.keys(entries).length) Storage.setItemSync(QUOTES_KEY, JSON.stringify(entries));
      else Storage.removeItemSync(QUOTES_KEY);
    },
  },
  randomUUID,
);

const focusListeners = new Map<string, Set<() => void>>();

/** Requests focus on the active session's composer input (used by Quote / Edit actions). */
export function requestComposerFocus(sessionId: string): void {
  const listeners = focusListeners.get(sessionId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function subscribeComposerFocus(sessionId: string, listener: () => void): () => void {
  let set = focusListeners.get(sessionId);
  if (!set) {
    set = new Set();
    focusListeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) focusListeners.delete(sessionId);
  };
}

export function addComposerQuote(computerKey: string, sessionId: string, text: string, source?: string): ComposerQuoteItem | undefined {
  return quotes.getState().add(composerDraftKey(computerKey, sessionId), text, source);
}

export function setComposerDraftText(computerKey: string, sessionId: string, text: string): void {
  drafts.getState().update(composerDraftKey(computerKey, sessionId), (current) => ({ ...current, text }));
}

export function transferComposerDraft(computerKey: string, fromSessionId: string, toSessionId: string): void {
  const fromKey = composerDraftKey(computerKey, fromSessionId);
  const toKey = composerDraftKey(computerKey, toSessionId);
  const draft = drafts.getState().entries[fromKey];
  const savedQuotes = quotes.getState().read(fromKey);
  if (!draft?.text && !draft?.attachments.length && savedQuotes.length === 0) return;
  if (draft?.text || draft?.attachments.length) {
    drafts.getState().update(toKey, () => ({
      text: draft.text,
      attachments: [...draft.attachments],
    }));
    drafts.getState().update(fromKey, () => EMPTY_DRAFT);
  }
  if (savedQuotes.length > 0) {
    quotes.getState().update(toKey, [...savedQuotes]);
    quotes.getState().clear(fromKey);
  }
}

// One subscription per store. Typing only touches the matching row, and
// only when its indicator changes between empty and present.
const indicators = new Map<string, Set<() => void>>();
function notifyIndicator(key: string) {
  for (const notify of indicators.get(key) ?? []) notify();
}
function draftPresent(draft: typeof EMPTY_DRAFT | undefined) {
  return !!(draft?.attachments.length || draft?.text.trim());
}
drafts.subscribe((state, prev) => {
  const key = state.changedKey;
  if (key && draftPresent(state.entries[key]) !== draftPresent(prev.entries[key])) notifyIndicator(key);
});
quotes.subscribe((state, prev) => {
  const key = state.changedKey;
  if (key && !!state.entries[key]?.length !== !!prev.entries[key]?.length) notifyIndicator(key);
});

export function useHasComposerDraft(sessionId: string) {
  const { hasDraft, hasQuotes } = useSessionDraftIndicators(sessionId);
  return hasDraft || hasQuotes;
}

export function useSessionDraftIndicators(sessionId: string, computerKey?: string): { hasDraft: boolean; hasQuotes: boolean } {
  const { computer } = useConnection();
  const key = composerDraftKey(computerKey ?? computer.key, sessionId);
  const subscribe = useCallback((notify: () => void) => {
    let set = indicators.get(key);
    if (!set) indicators.set(key, set = new Set());
    set.add(notify);
    return () => {
      set.delete(notify);
      if (!set.size) indicators.delete(key);
    };
  }, [key]);
  const read = () => (draftPresent(drafts.getState().entries[key]) ? 1 : 0) |
    (quotes.getState().entries[key]?.length ? 2 : 0);
  const flags = useSyncExternalStore(subscribe, read, read);
  return { hasDraft: !!(flags & 1), hasQuotes: !!(flags & 2) };
}

export function useComposerDraft(sessionId: string) {
  const { computer } = useConnection();
  const key = composerDraftKey(computer.key, sessionId);
  const draft = useStore(drafts, (state) => state.entries[key] ?? EMPTY_DRAFT);
  const readDraft = useCallback(() => drafts.getState().entries[key] ?? EMPTY_DRAFT, [key]);
  const setText = useCallback(
    (next: SetStateAction<string>) => {
      drafts.getState().update(key, (current) => ({ ...current, text: typeof next === "function" ? next(current.text) : next }));
    },
    [key],
  );
  const setAttachments = useCallback(
    (next: SetStateAction<DraftAttachment[]>) => {
      drafts.getState().update(key, (current) => ({ ...current, attachments: typeof next === "function" ? next(current.attachments) : next }));
    },
    [key],
  );
  return { ...draft, draftKey: key, readDraft, setText, setAttachments };
}

export function useComposerQuotes(sessionId: string) {
  const { computer } = useConnection();
  const key = composerDraftKey(computer.key, sessionId);
  const items = useStore(quotes, (state) => state.read(key));
  const addQuote = useCallback((text: string, source?: string) => quotes.getState().add(key, text, source), [key]);
  const removeQuote = useCallback((id: string) => quotes.getState().remove(key, id), [key]);
  const setQuotes = useCallback(
    (change: ComposerQuoteItem[] | ((current: ComposerQuoteItem[]) => ComposerQuoteItem[])) =>
      quotes.getState().update(key, change),
    [key],
  );
  const clearQuotes = useCallback(() => quotes.getState().clear(key), [key]);
  return { quotes: items, addQuote, removeQuote, setQuotes, clearQuotes };
}
