import type { HostLink } from "@linkshell/client-core";
import { terminalState as wireTerminalState, type TerminalInfo } from "@linkshell/wire";
import { useCallback, useSyncExternalStore } from "react";
import { useConnection } from "./client";
import { baseName } from "./format";
import { currentLocale, localText } from "./locale-text";

interface TerminalsSnapshot {
  terminals: TerminalInfo[];
  loaded: boolean;
  error: string;
}

interface TerminalLinkStore {
  snapshot: TerminalsSnapshot;
  listeners: Set<() => void>;
  generation: number;
  offOnline?: () => void;
  offChanged?: () => void;
  load: () => void;
}

const EMPTY_SNAPSHOT: TerminalsSnapshot = {
  terminals: [],
  loaded: false,
  error: "",
};

const getEmptySnapshot = () => EMPTY_SNAPSHOT;
const noopUnsubscribe = () => {};
const noopSubscribe = () => noopUnsubscribe;

// Shared per-HostLink store so multiple callers (attention sync, HomeList, Pad tabs, etc.)
// share one `terminals.list` RPC and one `terminal.changed` listener instead of duplicating them.
const terminalStores = new Map<HostLink, TerminalLinkStore>();

function notify(entry: TerminalLinkStore) {
  for (const listener of entry.listeners) listener();
}

function getOrCreateTerminalStore(link: HostLink): TerminalLinkStore {
  let entry = terminalStores.get(link);
  if (entry) return entry;
  entry = {
    snapshot: EMPTY_SNAPSHOT,
    listeners: new Set(),
    generation: 0,
    load: () => {
      const store = entry!;
      const requestGen = ++store.generation;
      if (store.snapshot.error !== "") {
        store.snapshot = { ...store.snapshot, error: "" };
        notify(store);
      }
      void link
        .call("terminals.list", {})
        .then((result) => {
          if (store.generation !== requestGen || store.listeners.size === 0) return;
          store.snapshot = { terminals: result.terminals, loaded: true, error: "" };
          notify(store);
        })
        .catch(() => {
          if (store.generation !== requestGen || store.listeners.size === 0) return;
          store.snapshot = { ...store.snapshot, error: localText({ zh: "未能同步终端，请重试。", en: "Couldn't sync terminals. Try again.", ja: "ターミナルを同期できませんでした。再試行してください。" }) };
          notify(store);
        });
    },
  };
  terminalStores.set(link, entry);
  return entry;
}

function subscribeLinkTerminals(link: HostLink, listener: () => void): () => void {
  const entry = getOrCreateTerminalStore(link);
  const firstSubscriber = entry.listeners.size === 0;
  entry.listeners.add(listener);
  if (firstSubscriber) {
    entry.snapshot = EMPTY_SNAPSHOT;
    entry.offOnline = typeof link.onOnline === "function" ? link.onOnline(() => entry.load()) : undefined;
    entry.offChanged =
      typeof link.on === "function"
        ? link.on("terminal.changed", ({ terminal, closed }) => {
            const rest = entry.snapshot.terminals.filter((item) => item.id !== terminal.id);
            const next = closed ? rest : [terminal, ...rest].sort((a, b) => b.createdAt - a.createdAt);
            entry.snapshot = { ...entry.snapshot, terminals: next };
            notify(entry);
          })
        : undefined;
    entry.load();
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      entry.generation += 1;
      entry.offOnline?.();
      entry.offChanged?.();
      entry.offOnline = undefined;
      entry.offChanged = undefined;
      terminalStores.delete(link);
    }
  };
}

/** The host's terminals, live: listed on connect and updated as they change. */
export function useTerminals(enabled = true): { terminals: TerminalInfo[]; loaded: boolean; error: string; retry: () => void } {
  const { link } = useConnection();
  const activeLink = enabled && link ? link : undefined;

  const subscribe = useCallback(
    (listener: () => void) => (activeLink ? subscribeLinkTerminals(activeLink, listener) : noopSubscribe()),
    [activeLink],
  );

  const getSnapshot = useCallback(
    () => (activeLink ? terminalStores.get(activeLink)?.snapshot ?? EMPTY_SNAPSHOT : EMPTY_SNAPSHOT),
    [activeLink],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getEmptySnapshot);

  const retry = useCallback(() => {
    if (!activeLink) return;
    const entry = terminalStores.get(activeLink);
    entry?.load();
  }, [activeLink]);

  return { terminals: snapshot.terminals, loaded: snapshot.loaded, error: snapshot.error, retry };
}

/**
 * The wire's reading of a terminal, except that a plain shell is named after
 * its directory: a list of shells all called "终端" tells them apart by nothing.
 * `named` says the title already is the directory, so a row doesn't repeat it.
 */
export function terminalState(terminal: TerminalInfo) {
  const state = wireTerminalState(terminal, currentLocale());
  const named = !state.mono && !!terminal.cwd;
  return { ...state, title: named ? baseName(terminal.cwd) : state.title, named };
}

export { commandTitle } from "@linkshell/wire";
