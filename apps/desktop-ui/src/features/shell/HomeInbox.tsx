import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import type { SessionSummary } from "@linkshell/wire";
import { computerNames, engine, useI18n, type Connection } from "@/core";
import { useRouter } from "@/core/router-store";
import { projectScopeStore, sessionGroup, sessionTitle, waitingLabel } from "@/core/session-tree";
import { AgentMark, DesktopIcon } from "@/icons";
import { SessionRunningIcon, StatusDot } from "@/primitives";
import { ApprovalCard } from "../session/ApprovalQuestionCards";
import { sessionKeyOf } from "../session/session-helpers";
import {
  displayComputerName,
  folderBasename,
  formatRelativeTimestamp,
  sessionActivity,
  sessionRecency,
  useMinuteTick,
  useRetainedMetadataConnections,
} from "./shell-helpers";
import "./HomeInbox.css";

interface Entry {
  connection: Connection;
  session: SessionSummary;
}

/** Every connection's sessions, re-read when any of those stores publishes new ones. */
function useSessionMaps(connections: readonly Connection[]): readonly Record<string, SessionSummary>[] {
  const subscribe = useCallback((notify: () => void) => {
    const offs = connections.map((connection) => connection.store.subscribe(notify));
    return () => offs.forEach((off) => off());
  }, [connections]);
  const last = useRef<Record<string, SessionSummary>[]>([]);
  const read = () => {
    const next = connections.map((connection) => connection.store.getState().sessions);
    if (next.length === last.current.length && next.every((map, i) => map === last.current[i])) return last.current;
    last.current = next;
    return next;
  };
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * What needs you first, with the approval or question right there; then what's working. Recent
 * sessions only when neither has anything: the sidebar already lists them.
 */
export function HomeInbox({ activeOnline }: { activeOnline: boolean }) {
  const { locale, t } = useI18n();
  const scope = useStore(projectScopeStore, (s) => s.scope);
  const computers = useStore(engine.state, (s) => s.computers);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const retained = useRetainedMetadataConnections(computers, scope === "all");
  const names = useStore(computerNames.store);
  const openSession = useRouter((s) => s.openSession);
  useMinuteTick();

  const connections = useMemo(() => {
    const byComputer = new Map<string, Connection>();
    if (activeConnection) byComputer.set(activeConnection.computer.key, activeConnection);
    if (scope === "all") {
      for (const [key, connection] of Object.entries(retained)) if (!byComputer.has(key)) byComputer.set(key, connection);
    }
    return [...byComputer.values()];
  }, [activeConnection, retained, scope]);
  const maps = useSessionMaps(connections);

  const entries = useMemo(
    () => connections
      .flatMap((connection, i) => Object.values(maps[i] ?? {}).filter((session) => !session.archived).map((session): Entry => ({ connection, session })))
      .sort((a, b) => sessionRecency(b.session) - sessionRecency(a.session)),
    [connections, maps],
  );
  const waiting = entries.filter(({ session }) => sessionGroup(session) === "waiting");
  const running = entries.filter(({ session }) => sessionGroup(session) === "running");
  const recent = waiting.length || running.length ? [] : entries.slice(0, 8);
  const showComputer = connections.length > 1;

  const keyOf = ({ connection, session }: Entry) => `${connection.computer.key}\n${session.id}`;
  const row = (entry: Entry, live: boolean) => {
    const { connection, session } = entry;
    const activity = sessionActivity(session, locale, live ? connection.computer.machine.online : activeOnline);
    const computer = showComputer ? displayComputerName(connection.computer, names, locale) : undefined;
    return (
      <button key={keyOf(entry)} type="button" className="home-recent-row" onClick={() => openSession(connection.computer.key, session.id)}>
        <span className="home-recent-row__lead" aria-hidden="true">
          <AgentMark agent={session.agent} size={15} />
          {activity && activity.kind !== "running" ? <StatusDot tone={activity.kind} size="sm" className="tree-session__dot" /> : null}
        </span>
        <span className="home-recent-row__title ls-truncate">{sessionTitle(session)}</span>
        {activity?.kind === "running" ? (
          <SessionRunningIcon size="xs" label={activity.label} />
        ) : activity && activity.kind !== "neutral" ? (
          <span className={`tree-session__pill tree-session__pill--${activity.kind}`}>{activity.label}</span>
        ) : null}
        <span className="home-recent-row__cwd ls-truncate">{computer ? `${folderBasename(session.cwd)} · ${computer}` : folderBasename(session.cwd)}</span>
        <span className="home-recent-row__time">{formatRelativeTimestamp(sessionRecency(session), locale)}</span>
      </button>
    );
  };

  const section = (title: string, children: React.ReactNode) => (
    <div className="home-recent-section">
      <h2 className="home-recent-section__heading">{title}</h2>
      {children}
    </div>
  );

  return (
    <>
      {waiting.length > 0
        ? section(`${t("desktop.home.waiting")} · ${waiting.length}`, (
          <div className="home-inbox__waiting">
            {waiting.map((entry) => {
              const { connection, session } = entry;
              const extra = session.pendingPermissions - 1;
              return (
                <article key={keyOf(entry)} className="home-inbox__item">
                  {row(entry, true)}
                  {session.permission ? (
                    <ApprovalCard
                      key={session.permission.requestId}
                      permission={session.permission}
                      connection={connection}
                      sessionId={session.id}
                      cwd={session.cwd}
                      sessionKey={sessionKeyOf(connection.computer.key, session.id)}
                    />
                  ) : (
                    <p className="home-inbox__note">
                      <DesktopIcon name="info" size="xs" />
                      {waitingLabel(session, locale)} · {t("desktop.home.openToAnswer")}
                    </p>
                  )}
                  {session.permission && extra > 0 ? (
                    <p className="home-inbox__note">{t("desktop.home.morePending", { count: extra })}</p>
                  ) : null}
                </article>
              );
            })}
          </div>
        ))
        : null}
      {running.length > 0
        ? section(`${t("desktop.home.running")} · ${running.length}`, (
          <div className="home-recent-list">
            {running.map((entry) => row(entry, true))}
          </div>
        ))
        : null}
      {recent.length > 0
        ? section(t("desktop.shell.recentSessions"), (
          <div className="home-recent-list">
            {recent.map((entry) => row(entry, false))}
          </div>
        ))
        : null}
    </>
  );
}
