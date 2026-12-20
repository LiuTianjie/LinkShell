import {
  attentionEvents,
  attentionPhase,
  attentionPhases,
  type AttentionEvent,
  type AttentionPhase,
  type Locale,
} from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import { isElectronDesktop, postDesktopMessage } from "../bridge/desktop-bridge";
import { computerName, computerNames, type Computer, type Connection } from "./connections";
import { engine } from "./engine";
import { getDesktopLocale } from "./i18n";
import { routerStore } from "./router-store";
import { sessionTitle, waitingLabel } from "./session-tree";

/**
 * What reaches the person outside the window: a system/browser notification when a session starts
 * waiting for them or finishes across any online computer, plus the total count of waiting sessions
 * on the app's icon (Electron) or browser tab title (browser workspace).
 *
 * Phase classification and transition rules live in `@linkshell/client-core` so `offline` and
 * `unknown` never collapse into `idle` or emit false `"finished"` alerts (U2).
 */
export {
  attentionEvents,
  attentionPhase,
  attentionPhases,
  type AttentionEvent,
  type AttentionPhase,
};

const OUTCOME: Record<Locale, { finished: string; failed: string }> = {
  zh: { finished: "已完成", failed: "出错" },
  en: { finished: "Finished", failed: "Failed" },
  ja: { finished: "完了", failed: "エラー" },
};

const TITLE_BADGE_PREFIX = /^\(\d+\)\s+/;

function folderName(cwd: string | undefined): string {
  const parts = (cwd ?? "").split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? "";
}

export function attentionMessage(
  event: AttentionEvent,
  session: SessionSummary,
  locale: Locale = getDesktopLocale(),
): { title: string; body: string } {
  const outcome = OUTCOME[locale] ?? OUTCOME.zh;
  const label =
    event.kind === "waiting"
      ? waitingLabel(session, locale)
      : event.kind === "failed"
        ? outcome.failed
        : outcome.finished;
  const folder = folderName(session.cwd);
  return { title: sessionTitle(session), body: folder ? `${label} · ${folder}` : label };
}

export interface BrowserNotificationInstance {
  onclick: ((this: unknown, ev: Event) => unknown) | null;
  onclose?: ((this: unknown, ev: Event) => unknown) | null;
  close?: () => void;
}

export interface BrowserNotificationCtor {
  readonly permission: NotificationPermission;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstance;
}

export interface BrowserAttentionEnv {
  document?: Pick<Document, "title" | "visibilityState"> & {
    hasFocus?: () => boolean;
  };
  Notification?: BrowserNotificationCtor;
  focusWindow?: () => void;
  onSelectSession?: (computerKey: string, sessionId: string) => void;
}

export interface AttentionDeps {
  post?: (message: Record<string, unknown>) => boolean;
  /** Single-connection subscription override (kept for test harnesses). */
  subscribeConnection?: (listener: (connection: Connection | undefined) => void) => () => void;
  /** Multi-computer subscription reporting all online/active connections. */
  subscribeConnections?: (listener: (connections: Connection[]) => void) => () => void;
  /** Browser-mode document/Notification overrides for unit testing. */
  browser?: BrowserAttentionEnv;
}

function hasNativeNotificationBridge(): boolean {
  if (isElectronDesktop) return true;
  if (typeof window === "undefined") return false;
  return Boolean(
    window.linkshellDesktop?.postMessage ||
      window.webkit?.messageHandlers?.linkshellDesktop,
  );
}

function sameConnections(left: readonly Connection[], right: readonly Connection[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Keeps lightweight metadata-only connections across every online computer in `engine.state`
 * (without starting WebRTC `HostStreams`) so background computers also trigger approval/completion
 * notifications and contribute to the badge count.
 */
function subscribeOnlineConnections(
  listener: (connections: Connection[]) => void,
): () => void {
  const retained = new Map<string, { connection: Connection; release: () => void }>();
  let lastEmitted: Connection[] = [];
  let stopped = false;

  const releaseAll = () => {
    for (const entry of retained.values()) {
      try {
        entry.release();
      } catch {
        // Ignore teardown errors when the engine has already stopped.
      }
    }
    retained.clear();
  };

  const sync = () => {
    if (stopped) return;
    const state = engine.state.getState();
    if (state.locked) {
      releaseAll();
      if (lastEmitted.length > 0) {
        lastEmitted = [];
        listener([]);
      }
      return;
    }

    const desired = new Map<string, Computer>();
    for (const computer of state.computers) {
      if (computer.machine.online) {
        desired.set(computer.key, computer);
      }
    }

    for (const [key, entry] of [...retained.entries()]) {
      if (!desired.has(key)) {
        try {
          entry.release();
        } catch {
          // Ignore teardown errors when the engine has already stopped.
        }
        retained.delete(key);
      }
    }

    if (state.ready) {
      for (const [key, computer] of desired) {
        if (retained.has(key)) continue;
        try {
          retained.set(key, engine.retainComputer(computer, { metadataOnly: true }));
        } catch {
          // Engine identity may still be booting or stopping.
        }
      }
    }

    const byKey = new Map<string, Connection>();
    for (const [key, entry] of retained) {
      byKey.set(key, entry.connection);
    }
    if (state.connection && !byKey.has(state.connection.computer.key)) {
      byKey.set(state.connection.computer.key, state.connection);
    }
    const next = [...byKey.values()];
    if (!sameConnections(lastEmitted, next)) {
      lastEmitted = next;
      listener(next);
    }
  };

  sync();
  const unsubscribe = engine.state.subscribe((state, previous) => {
    if (
      state.computers !== previous.computers ||
      state.connection !== previous.connection ||
      state.ready !== previous.ready ||
      state.locked !== previous.locked
    ) {
      sync();
    }
  });

  return () => {
    stopped = true;
    unsubscribe();
    releaseAll();
  };
}

function createBrowserAttentionSink(env: BrowserAttentionEnv = {}): {
  post: (message: Record<string, unknown>) => boolean;
  dispose: () => void;
} {
  const doc = env.document ?? (typeof document !== "undefined" ? document : undefined);
  const NotificationCtor =
    env.Notification ??
    (typeof Notification !== "undefined"
      ? (Notification as unknown as BrowserNotificationCtor)
      : undefined);
  const focusWindow =
    env.focusWindow ??
    (() => {
      if (typeof window !== "undefined" && typeof window.focus === "function") {
        window.focus();
      }
    });
  const onSelectSession =
    env.onSelectSession ??
    ((computerKey: string, sessionId: string) => {
      const computer = engine.computerForKey(computerKey);
      if (computer) engine.select(computer);
      routerStore.getState().openSession(computerKey, sessionId);
    });

  const baseTitle = (doc?.title ?? "").replace(TITLE_BADGE_PREFIX, "").trim() || "LinkShell";
  const activeNotifications = new Map<string, BrowserNotificationInstance>();
  let touchedTitle = false;

  const isDocumentHiddenOrBlurred = (): boolean => {
    if (!doc) return false;
    if (doc.visibilityState === "hidden") return true;
    if (typeof doc.hasFocus === "function") return !doc.hasFocus();
    return false;
  };

  const applyTitleBadge = (count: number) => {
    if (!doc) return;
    if (count > 0) {
      doc.title = `(${count}) ${baseTitle}`;
      touchedTitle = true;
    } else if (touchedTitle || TITLE_BADGE_PREFIX.test(doc.title)) {
      doc.title = baseTitle;
      touchedTitle = false;
    }
  };

  return {
    post(message: Record<string, unknown>): boolean {
      if (message.action === "badge") {
        const count =
          typeof message.count === "number" && Number.isFinite(message.count) && message.count > 0
            ? Math.floor(message.count)
            : 0;
        applyTitleBadge(count);
        return true;
      }
      if (message.action === "notify") {
        if (
          !NotificationCtor ||
          NotificationCtor.permission !== "granted" ||
          !isDocumentHiddenOrBlurred()
        ) {
          return false;
        }
        const id = typeof message.id === "string" ? message.id : "";
        const title = typeof message.title === "string" ? message.title : "";
        const body = typeof message.body === "string" ? message.body : "";
        const computerKey = typeof message.computerKey === "string" ? message.computerKey : "";
        const sessionId = typeof message.sessionId === "string" ? message.sessionId : "";
        if (!id || !title) return false;

        activeNotifications.get(id)?.close?.();
        try {
          const shown = new NotificationCtor(title, { body, tag: id });
          activeNotifications.set(id, shown);
          const forget = () => {
            if (activeNotifications.get(id) === shown) activeNotifications.delete(id);
          };
          shown.onclick = () => {
            forget();
            focusWindow();
            if (computerKey && sessionId) onSelectSession(computerKey, sessionId);
            shown.close?.();
          };
          shown.onclose = forget;
          return true;
        } catch {
          return false;
        }
      }
      return false;
    },
    dispose() {
      for (const item of activeNotifications.values()) item.close?.();
      activeNotifications.clear();
      applyTitleBadge(0);
    },
  };
}

interface TrackedConnection {
  connection: Connection;
  phases: Map<string, AttentionPhase>;
  waiting: number;
  detach: () => void;
}

export function startSessionAttention(deps: AttentionDeps = {}): () => void {
  const useNative = Boolean(deps.post) || hasNativeNotificationBridge();
  const browserSink = useNative ? undefined : createBrowserAttentionSink(deps.browser);
  const post = deps.post ?? (browserSink ? browserSink.post : postDesktopMessage);

  const subscribe: (listener: (connections: Connection[]) => void) => () => void =
    deps.subscribeConnections ??
    (deps.subscribeConnection
      ? (listener) => deps.subscribeConnection!((conn) => listener(conn ? [conn] : []))
      : subscribeOnlineConnections);

  const tracked = new Map<Connection, TrackedConnection>();
  let badge = -1;
  const setBadge = (count: number) => {
    if (count === badge) return;
    badge = count;
    post({ action: "badge", count });
  };
  const syncBadge = () => {
    let total = 0;
    for (const entry of tracked.values()) total += entry.waiting;
    setBadge(total);
  };

  const attachConnection = (connection: Connection): TrackedConnection => {
    const computerKey = connection.computer.key;
    const entry: TrackedConnection = {
      connection,
      // The store keeps its summaries while the link is down, so what changed during a sleep or a
      // network change shows up as one difference when the list is read again: still worth saying.
      phases: new Map<string, AttentionPhase>(),
      waiting: 0,
      detach: () => {},
    };

    const observe = () => {
      const state = connection.store.getState();
      const next = attentionPhases(state.sessions ?? {});
      if (state.status === "online") {
        const machineLabel =
          tracked.size > 1 && connection.computer.machine
            ? computerName(connection.computer, computerNames.store.getState())
            : "";
        for (const event of attentionEvents(entry.phases, next, state.sessions)) {
          const session = state.sessions[event.sessionId];
          if (!session) continue;
          const message = attentionMessage(event, session);
          const body = machineLabel ? `${message.body} · ${machineLabel}` : message.body;
          post({
            action: "notify",
            id: `${computerKey}:${event.sessionId}`,
            computerKey,
            sessionId: event.sessionId,
            title: message.title,
            body,
          });
        }
      }
      entry.phases = next;
      let waiting = 0;
      for (const phase of next.values()) if (phase === "waiting") waiting += 1;
      entry.waiting = waiting;
      syncBadge();
    };

    tracked.set(connection, entry);
    observe();
    entry.detach = connection.store.subscribe((state, previous) => {
      if (state.sessions !== previous.sessions || state.status !== previous.status) observe();
    });
    return entry;
  };

  const unsubscribe = subscribe((connections) => {
    const nextSet = new Set(connections);
    for (const [conn, entry] of [...tracked.entries()]) {
      if (!nextSet.has(conn)) {
        entry.detach();
        tracked.delete(conn);
      }
    }
    for (const conn of connections) {
      if (!tracked.has(conn)) {
        attachConnection(conn);
      }
    }
    syncBadge();
  });

  return () => {
    unsubscribe();
    for (const entry of tracked.values()) entry.detach();
    tracked.clear();
    setBadge(0);
    browserSink?.dispose();
  };
}
