import {
  attentionEvents,
  attentionPhase,
  attentionPhases,
  commandApproval,
  type AttentionEvent,
  type AttentionPhase,
  type Locale,
} from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import {
  DESKTOP_COMMAND_EVENT,
  DESKTOP_FOCUS_EVENT,
  isElectronDesktop,
  postDesktopMessage,
  setDesktopTaskbarProgress,
  updateDesktopMenuBarAttention,
  type DesktopMenuBarAttentionItem,
  type DesktopMessage,
  type DesktopTaskbarProgressState,
} from "../bridge/desktop-bridge";
import { dispatchDesktopCommand } from "../bridge/shortcuts";
import { computerName, computerNames, type Computer, type Connection } from "./connections";
import { playGentleAttentionChime } from "./desktop-sound";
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
};

const OUTCOME: Record<Locale, { finished: string; failed: string }> = {
  zh: { finished: "已完成", failed: "出错" },
  en: { finished: "Finished", failed: "Failed" },
  ja: { finished: "完了", failed: "エラー" },
};

const TITLE_BADGE_PREFIX = /^\(\d+\)\s+/;
const DEFAULT_WINDOW_TITLE = "LinkShell";

let baseWindowTitle = DEFAULT_WINDOW_TITLE;
let hasExplicitBaseTitle = false;
let activeWaitingCount = 0;
const baseTitleListeners = new Set<(title: string) => void>();

function normalizeBaseWindowTitle(title: string): string {
  const cleaned = title.replace(TITLE_BADGE_PREFIX, "").trim();
  return cleaned || DEFAULT_WINDOW_TITLE;
}

export function getBaseWindowTitle(): string {
  return baseWindowTitle;
}

/**
 * Sets the dynamic base window/document title (e.g. `"Session — Project — LinkShell"`).
 * Composes cleanly with the `(N) ` unread badge prefix instead of being overwritten back to `"LinkShell"`.
 */
export function setBaseWindowTitle(title: string): void {
  const next = normalizeBaseWindowTitle(title);
  baseWindowTitle = next;
  hasExplicitBaseTitle = true;
  if (baseTitleListeners.size > 0) {
    for (const listener of baseTitleListeners) listener(next);
  } else if (typeof document !== "undefined") {
    document.title = activeWaitingCount > 0 ? `(${activeWaitingCount}) ${next}` : next;
  }
}

export function resetBaseWindowTitleForTests(): void {
  baseWindowTitle = DEFAULT_WINDOW_TITLE;
  hasExplicitBaseTitle = false;
  activeWaitingCount = 0;
}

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

interface BrowserNotificationInstance {
  onclick: ((this: unknown, ev: Event) => unknown) | null;
  onclose?: ((this: unknown, ev: Event) => unknown) | null;
  close?: () => void;
}

interface BrowserNotificationCtor {
  readonly permission: NotificationPermission;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstance;
}

interface BrowserAttentionEnv {
  document?: Pick<Document, "title" | "visibilityState"> & {
    hasFocus?: () => boolean;
  };
  Notification?: BrowserNotificationCtor;
  focusWindow?: () => void;
  onSelectSession?: (computerKey: string, sessionId: string) => void;
}

interface AttentionDeps {
  post?: (message: DesktopMessage) => boolean;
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

  const initialTitle =
    (doc?.title ?? "").replace(TITLE_BADGE_PREFIX, "").trim() || DEFAULT_WINDOW_TITLE;
  let currentBaseTitle = hasExplicitBaseTitle ? baseWindowTitle : initialTitle;
  let currentCount = 0;
  const activeNotifications = new Map<string, BrowserNotificationInstance>();
  let touchedTitle = false;

  const isDocumentHiddenOrBlurred = (): boolean => {
    if (!doc) return false;
    if (doc.visibilityState === "hidden") return true;
    if (typeof doc.hasFocus === "function") return !doc.hasFocus();
    return false;
  };

  const applyTitleBadge = (count: number) => {
    currentCount = count;
    if (!doc) return;
    if (count > 0) {
      doc.title = `(${count}) ${currentBaseTitle}`;
      touchedTitle = true;
    } else if (touchedTitle || TITLE_BADGE_PREFIX.test(doc.title) || hasExplicitBaseTitle) {
      doc.title = currentBaseTitle;
      touchedTitle = false;
    }
  };

  const onBaseTitleChange = (nextTitle: string) => {
    currentBaseTitle = nextTitle;
    if (!doc) return;
    doc.title = currentCount > 0 ? `(${currentCount}) ${currentBaseTitle}` : currentBaseTitle;
    touchedTitle = currentCount > 0;
  };
  baseTitleListeners.add(onBaseTitleChange);

  if (hasExplicitBaseTitle && doc) {
    doc.title = currentBaseTitle;
  }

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
      if (message.action === "notifyClear") {
        const id = typeof message.id === "string" ? message.id : "";
        if (!id) return false;
        const shown = activeNotifications.get(id);
        if (shown) {
          activeNotifications.delete(id);
          shown.close?.();
        }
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
      baseTitleListeners.delete(onBaseTitleChange);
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
  running: number;
  detach: () => void;
}

export function startSessionAttention(deps: AttentionDeps = {}): () => void {
  const useNative = Boolean(deps.post) || hasNativeNotificationBridge();
  const syncNativeShellExtras = !deps.post && hasNativeNotificationBridge();
  const browserSink = useNative ? undefined : createBrowserAttentionSink(deps.browser);
  const post = deps.post ?? (browserSink ? browserSink.post : postDesktopMessage);

  const subscribe: (listener: (connections: Connection[]) => void) => () => void =
    deps.subscribeConnections ??
    (deps.subscribeConnection
      ? (listener) => deps.subscribeConnection!((conn) => listener(conn ? [conn] : []))
      : subscribeOnlineConnections);

  const tracked = new Map<Connection, TrackedConnection>();
  let badge = -1;
  let lastProgressState: DesktopTaskbarProgressState | undefined;
  let lastMenuBarSignature = "";

  const setBadge = (count: number) => {
    if (count === badge) return;
    badge = count;
    activeWaitingCount = count;
    post({ action: "badge", count });
  };

  const syncNativeExtras = () => {
    if (!syncNativeShellExtras) return;
    let waitingCount = 0;
    let runningCount = 0;
    const waitingItems: Array<{ item: DesktopMenuBarAttentionItem; updatedAt: number }> = [];
    const runningItems: Array<{ item: DesktopMenuBarAttentionItem; updatedAt: number }> = [];
    const multiComputer = tracked.size > 1;
    const names = multiComputer ? computerNames.store.getState() : undefined;

    for (const entry of tracked.values()) {
      waitingCount += entry.waiting;
      runningCount += entry.running;
      const computerKey = entry.connection.computer.key;
      const machineLabel =
        multiComputer && names && entry.connection.computer.machine
          ? computerName(entry.connection.computer, names)
          : "";
      const sessions = entry.connection.store.getState().sessions ?? {};
      for (const [sessionId, phase] of entry.phases) {
        if (phase !== "waiting" && phase !== "running") continue;
        const session = sessions[sessionId];
        if (!session) continue;
        const title = sessionTitle(session);
        const label = machineLabel ? `${title} · ${machineLabel}` : title;
        const item: DesktopMenuBarAttentionItem = {
          id: `${computerKey}:${sessionId}`,
          label,
          kind: phase,
          computerKey,
          sessionId,
        };
        const updatedAt = typeof session.updatedAt === "number" ? session.updatedAt : 0;
        if (phase === "waiting") waitingItems.push({ item, updatedAt });
        else runningItems.push({ item, updatedAt });
      }
    }

    waitingItems.sort((a, b) => b.updatedAt - a.updatedAt);
    runningItems.sort((a, b) => b.updatedAt - a.updatedAt);
    const items = [
      ...waitingItems.map((entry) => entry.item),
      ...runningItems.map((entry) => entry.item),
    ].slice(0, 12);

    const progressState: DesktopTaskbarProgressState =
      waitingCount > 0 ? "waiting" : runningCount > 0 ? "running" : "none";
    if (progressState !== lastProgressState) {
      lastProgressState = progressState;
      setDesktopTaskbarProgress(progressState);
    }

    const signature = JSON.stringify({ waitingCount, runningCount, items });
    if (signature !== lastMenuBarSignature) {
      lastMenuBarSignature = signature;
      updateDesktopMenuBarAttention({ waitingCount, runningCount, items });
    }
  };

  const syncBadge = () => {
    let total = 0;
    for (const entry of tracked.values()) total += entry.waiting;
    setBadge(total);
    syncNativeExtras();
  };

  // Report foreground session presence (`client.presence`) to the host so mobile Live Activities
  // update silently while the user is actively watching the same session on desktop.
  const lastPresenceByConn = new WeakMap<Connection, string>();
  const unsupportedPresenceConns = new WeakSet<Connection>();
  let nativeWindowFocused: boolean | undefined;
  const isForegroundActive = (): boolean => {
    if (nativeWindowFocused === false) return false;
    if (typeof document === "undefined") return false;
    if (document.visibilityState === "hidden") return false;
    if (nativeWindowFocused === true) return true;
    return typeof document.hasFocus !== "function" || document.hasFocus();
  };
  const syncPresence = () => {
    const route = routerStore.getState().activeRoute;
    const docActive = isForegroundActive();
    for (const connection of tracked.keys()) {
      if (unsupportedPresenceConns.has(connection)) continue;
      if (connection.store.getState().status !== "online") continue;
      const call = connection.link?.call;
      if (typeof call !== "function") continue;
      const focusedSessionId =
        docActive && route.kind === "session" && route.computerKey === connection.computer.key
          ? route.sessionId
          : null;
      const sig = `${docActive ? 1 : 0}:${focusedSessionId ?? ""}`;
      if (lastPresenceByConn.get(connection) === sig) continue;
      lastPresenceByConn.set(connection, sig);
      void Promise.resolve(
        call.call(connection.link, "client.presence", {
          active: docActive,
          focusedSessionId,
        }),
      ).catch((error: unknown) => {
        const code = (error as { code?: unknown })?.code;
        if (code === -32601 || code === "not_supported") {
          unsupportedPresenceConns.add(connection);
        } else {
          lastPresenceByConn.delete(connection);
        }
      });
    }
  };

  const activeNotifiedIds = new Set<string>();
  const clearNotification = (id: string) => {
    if (!activeNotifiedIds.delete(id)) return;
    post({ action: "notifyClear", id });
  };

  const isActivelyViewingSession = (computerKey: string, sessionId: string): boolean => {
    if (!isForegroundActive()) return false;
    const route = routerStore.getState().activeRoute;
    return (
      route.kind === "session" &&
      route.computerKey === computerKey &&
      route.sessionId === sessionId
    );
  };

  // Allow or Deny picked on the notification: answer that exact request while it is still the one
  // waiting; otherwise open the session, so the person answers what is there now.
  const onNotificationAnswer = (event: Event) => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail ?? {};
    const { command, computerKey, sessionId, requestId, optionId } = detail;
    if (command !== "respond-permission") return;
    if (typeof computerKey !== "string" || typeof sessionId !== "string") return;
    if (typeof requestId !== "string" || typeof optionId !== "string") return;
    const connection = [...tracked.keys()].find((c) => c.computer.key === computerKey);
    const state = connection?.store.getState();
    const open = () => {
      dispatchDesktopCommand({ command: "open-session", computerKey, sessionId });
      post({ action: "focusWindow" });
    };
    if (!state || state.status !== "online" || state.sessions[sessionId]?.permission?.requestId !== requestId) {
      open();
      return;
    }
    void state.respond(sessionId, requestId, optionId).catch(open);
  };

  const attachConnection = (connection: Connection): TrackedConnection => {
    const computerKey = connection.computer.key;
    const entry: TrackedConnection = {
      connection,
      // The store keeps its summaries while the link is down, so what changed during a sleep or a
      // network change shows up as one difference when the list is read again: still worth saying.
      phases: new Map<string, AttentionPhase>(),
      waiting: 0,
      running: 0,
      detach: () => {},
    };

    const observe = () => {
      const state = connection.store.getState();
      const next = attentionPhases(state.sessions ?? {});
      if (state.status !== "online") {
        // Reconnecting creates a fresh host RPC context; drop cached presence so it re-syncs on return.
        lastPresenceByConn.delete(connection);
      } else {
        syncPresence();
        // Dismiss stale notifications once a waiting session has been resolved or archived.
        for (const [sid, prevPhase] of entry.phases) {
          if (prevPhase === "waiting" && next.get(sid) !== "waiting") {
            clearNotification(`${computerKey}:${sid}`);
          }
        }
        const machineLabel =
          tracked.size > 1 && connection.computer.machine
            ? computerName(connection.computer, computerNames.store.getState())
            : "";
        let chimeKind: "waiting" | "done" | undefined;
        for (const event of attentionEvents(entry.phases, next, state.sessions)) {
          const session = state.sessions[event.sessionId];
          if (!session) continue;
          const message = attentionMessage(event, session);
          const body = machineLabel ? `${message.body} · ${machineLabel}` : message.body;
          const id = `${computerKey}:${event.sessionId}`;
          activeNotifiedIds.add(id);
          const approval = event.kind === "waiting" && session.permission
            ? commandApproval(session.permission, getDesktopLocale())
            : undefined;
          post({
            action: "notify",
            id,
            computerKey,
            sessionId: event.sessionId,
            title: message.title,
            body,
            ...(approval ? { approval } : {}),
          });
          // Skip audible chime when the user is actively looking at this exact session in the foreground.
          if (!isActivelyViewingSession(computerKey, event.sessionId)) {
            if (event.kind === "waiting") chimeKind = "waiting";
            else if (!chimeKind) chimeKind = "done";
          }
        }
        if (chimeKind) {
          playGentleAttentionChime(chimeKind);
        }
      }
      entry.phases = next;
      let waiting = 0;
      let running = 0;
      for (const phase of next.values()) {
        if (phase === "waiting") waiting += 1;
        else if (phase === "running") running += 1;
      }
      entry.waiting = waiting;
      entry.running = running;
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

  // Clear any lingering notification as soon as the user navigates to that session.
  const detachRouter = routerStore.subscribe((state, prev) => {
    const route = state.activeRoute;
    if (route === prev.activeRoute) return;
    if (route.kind === "session") {
      clearNotification(`${route.computerKey}:${route.sessionId}`);
    }
    syncPresence();
  });

  const onWindowFocus = () => {
    nativeWindowFocused = true;
    const route = routerStore.getState().activeRoute;
    if (route.kind === "session") {
      clearNotification(`${route.computerKey}:${route.sessionId}`);
    }
    syncPresence();
  };
  const onWindowBlur = () => {
    nativeWindowFocused = false;
    syncPresence();
  };
  const onVisibilityChange = () => {
    syncPresence();
  };
  const onDesktopFocus = (event: Event) => {
    const focused = (event as CustomEvent<{ focused?: boolean }>).detail?.focused;
    if (typeof focused !== "boolean") return;
    nativeWindowFocused = focused;
    if (focused) {
      const route = routerStore.getState().activeRoute;
      if (route.kind === "session") {
        clearNotification(`${route.computerKey}:${route.sessionId}`);
      }
    }
    syncPresence();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener(DESKTOP_FOCUS_EVENT, onDesktopFocus);
    window.addEventListener(DESKTOP_COMMAND_EVENT, onNotificationAnswer);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  syncPresence();

  return () => {
    detachRouter();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener(DESKTOP_FOCUS_EVENT, onDesktopFocus);
      window.removeEventListener(DESKTOP_COMMAND_EVENT, onNotificationAnswer);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    unsubscribe();
    for (const entry of tracked.values()) entry.detach();
    tracked.clear();
    activeNotifiedIds.clear();
    setBadge(0);
    if (syncNativeShellExtras) {
      if (lastProgressState !== "none") {
        lastProgressState = "none";
        setDesktopTaskbarProgress("none");
      }
      const emptySig = JSON.stringify({ waitingCount: 0, runningCount: 0, items: [] });
      if (lastMenuBarSignature !== emptySig) {
        lastMenuBarSignature = emptySig;
        updateDesktopMenuBarAttention({ waitingCount: 0, runningCount: 0, items: [] });
      }
    }
    browserSink?.dispose();
  };
}
