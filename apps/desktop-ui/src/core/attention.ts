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
import type { Connection } from "./connections";
import { engine } from "./engine";
import { getDesktopLocale } from "./i18n";
import { sessionTitle, waitingLabel } from "./session-tree";

/**
 * What reaches the person outside the window: a system notification when a session starts
 * waiting for them or finishes, and the number of sessions waiting on the app's icon. The main
 * process decides whether a notification is shown (the setting, and whether the window already
 * has their eyes); this only reports what changed.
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

export interface AttentionDeps {
  post?: (message: Record<string, unknown>) => boolean;
  /** The connection whose sessions are watched: the selected computer's. */
  subscribeConnection?: (listener: (connection: Connection | undefined) => void) => () => void;
}

function subscribeSelectedConnection(
  listener: (connection: Connection | undefined) => void,
): () => void {
  listener(engine.state.getState().connection);
  return engine.state.subscribe((state, previous) => {
    if (state.connection !== previous.connection) listener(state.connection);
  });
}

export function startSessionAttention(deps: AttentionDeps = {}): () => void {
  if (!deps.post && !isElectronDesktop) return () => {};
  const post = deps.post ?? postDesktopMessage;
  const subscribe = deps.subscribeConnection ?? subscribeSelectedConnection;

  let detach: (() => void) | undefined;
  let badge = -1;
  const setBadge = (count: number) => {
    if (count === badge) return;
    badge = count;
    post({ action: "badge", count });
  };

  const unsubscribe = subscribe((connection) => {
    detach?.();
    detach = undefined;
    if (!connection) {
      setBadge(0);
      return;
    }
    const computerKey = connection.computer.key;
    // The store keeps its summaries while the link is down, so what changed during a sleep or a
    // network change shows up as one difference when the list is read again: still worth saying.
    let phases = new Map<string, AttentionPhase>();
    const observe = () => {
      const state = connection.store.getState();
      const next = attentionPhases(state.sessions ?? {});
      if (state.status === "online") {
        for (const event of attentionEvents(phases, next, state.sessions)) {
          const session = state.sessions[event.sessionId];
          if (!session) continue;
          post({
            action: "notify",
            id: `${computerKey}:${event.sessionId}`,
            computerKey,
            sessionId: event.sessionId,
            ...attentionMessage(event, session),
          });
        }
      }
      phases = next;
      let waiting = 0;
      for (const phase of next.values()) if (phase === "waiting") waiting += 1;
      setBadge(waiting);
    };
    observe();
    detach = connection.store.subscribe((state, previous) => {
      if (state.sessions !== previous.sessions || state.status !== previous.status) observe();
    });
  });

  return () => {
    unsubscribe();
    detach?.();
    setBadge(0);
  };
}
