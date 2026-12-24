import type { SessionView } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import { useMemo } from "react";
import { useActions, useClient, useConnection, useSessionSubscriber } from "@/lib/client";
import { listComputers, reconnectRelays, useComputers } from "@/lib/computers";
import { useIOSAttentionSync, useNativeAppLanguage } from "@/lib/session-attention";
import { useLocale } from "@/lib/locale";
import { useSystemLocaleRefresh } from "@/lib/system-locale-refresh";
import { useTerminals } from "@/lib/terminals";
import { useLiveActivityPush } from "@/lib/live-activity-push";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { useIOSWatchSync } from "@/lib/watch-sync";

/** Also mounted on cold launches straight from an activity. */
export function IOSAttentionSync() {
  const { locale, preference } = useLocale();
  useNativeAppLanguage(locale, preference === "system");
  useSystemLocaleRefresh(preference === "system");
  useLiveActivityPush(locale);
  // Never key by `computer.key`: unmounting mid-Watch-command aborts replies and tears down schedulers.
  return <ComputerAttentionSync />;
}

/**
 * Structural signature over `state.views` (1–12 entries) excluding streaming text content so
 * plain agent/thought token chunks never re-render `ComputerAttentionSync` or re-run Live
 * Activity / Watch transition checks at 60Hz.
 */
export function attentionViewsSignature(
  sessions: Record<string, SessionSummary>,
  views: Record<string, SessionView>,
): string {
  const keys = Object.keys(views);
  if (keys.length === 0) return "";
  const parts: string[] = [];
  for (const id of keys) {
    const view = views[id];
    if (!view) continue;
    const sessionSeq = sessions[id]?.lastSeq ?? 0;
    const fresh = view.lastSeq >= sessionSeq ? (view.lastSeq > sessionSeq ? 2 : 1) : 0;
    const items = view.items;
    const tail = items.length > 0 ? items[items.length - 1] : undefined;
    const tailKey = !tail
      ? ""
      : tail.kind === "tool"
        ? `t:${tail.id}:${tail.title}:${tail.toolKind ?? ""}:${tail.status}`
        : tail.kind === "agent" || tail.kind === "thought"
          ? `${tail.kind[0]}:${tail.id}:${tail.streaming ? 1 : 0}`
          : `${tail.kind}:${tail.id}`;
    const permId = view.permissions?.[0]?.requestId ?? "";
    const goal = view.goal ? `${view.goal.status}:${view.goal.objective}` : "";
    parts.push(
      `${id}|${fresh}|${view.title ?? ""}|${view.state}|${view.turnActive ? 1 : 0}|${view.permissions?.length ?? 0}:${permId}|${items.length}|${tailKey}|${goal}|${view.config?.length ?? 0}`,
    );
  }
  return parts.join("\n");
}

function ComputerAttentionSync() {
  const { computer, link } = useConnection();
  const actions = useActions();
  const subscribeSession = useSessionSubscriber();
  const sessionsById = useClient((state) => state.sessions);
  const sessions = useMemo(() => Object.values(sessionsById), [sessionsById]);
  const loaded = useClient((state) => state.sessionsLoaded);
  const names = useComputerNames((state) => state.names);
  const online = useClient((state) => state.status === "online");
  const computerKey = computer.key;
  const selectCoarseViews = useMemo(() => {
    let lastSig: string | undefined;
    let lastViews: Record<string, SessionView> | undefined;
    return (state: { sessions: Record<string, SessionSummary>; views: Record<string, SessionView> }) => {
      const sig = `${computerKey}\n${attentionViewsSignature(state.sessions, state.views)}`;
      if (lastViews !== undefined && sig === lastSig) return lastViews;
      lastSig = sig;
      lastViews = state.views;
      return lastViews;
    };
  }, [computerKey]);
  const views = useClient(selectCoarseViews);
  const progress = useClient((state) => state.promptProgress);
  const machine = useClient((state) => state.machine);
  const projects = useClient((state) => state.projects);
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const relayStatus = useComputers((state) => state.relayStatus);
  const { terminals, loaded: terminalsLoaded } = useTerminals();
  const { locale } = useLocale();

  const computerName = computerDisplayName(computer, names);
  const watchComputers = useMemo(
    () =>
      listComputers({ saved, live }).map((item) => ({
        key: item.key,
        name: computerDisplayName(item, names),
        online:
          item.key === computer.key
            ? online
            : item.kind === "relay"
              ? item.machine.online && relayStatus[item.gateway] === "online"
              : false,
        selected: item.key === computer.key,
      })),
    [saved, live, names, computer.key, online, relayStatus],
  );

  useIOSAttentionSync(
    computerName,
    sessions,
    terminals,
    online,
    views,
    progress,
    computer.key,
    loaded && terminalsLoaded,
    locale,
  );

  useIOSWatchSync(
    {
      computerKey: computer.key,
      computerName,
      sessions,
      terminals,
      online,
      views,
      promptProgress: progress,
      computers: watchComputers,
      agents: machine?.agents,
      projects,
      homeDir: machine?.home,
      locale,
    },
    {
      computerKey: computer.key,
      online,
      sessions: sessionsById,
      views,
      computers: watchComputers,
      selectComputer: (key) => useComputers.getState().select(key),
      actions,
      subscribeSession,
      reconnect: reconnectRelays,
      createTerminal: async ({ cwd, command }) => {
        const res = await link.call("terminals.create", {
          ...(cwd ? { cwd } : {}),
          ...(command ? { command } : {}),
          cols: 80,
          rows: 24,
        });
        return res.terminal;
      },
      terminalInput: async (terminalId, data) => {
        await link.call("terminals.input", { terminalId, data });
      },
      closeTerminal: async (terminalId) => {
        await link.call("terminals.close", { terminalId });
      },
    },
    !online || (loaded && terminalsLoaded),
    link,
  );
  return null;
}
