import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { HostLink, TunnelSocket, type ClientSnapshot } from "@linkshell/client-core";
import type { ProjectSummary, SessionSummary } from "@linkshell/wire";
import { accessToken, type Connection } from "./client";
import { relayFor, type Computer } from "./computers";
import { mobileChannelCodec } from "@/lib/channel-codec";
import { deviceIdentity } from "./identity";
import { createSocket } from "./socket";
import { useAccount } from "./account";
import { localText } from "./locale-text";

export interface ProjectOverview {
  projects: ProjectSummary[];
  sessions: SessionSummary[];
  loaded: boolean;
  partial: boolean;
  error?: string;
}

const emptyOverview = (): ProjectOverview => ({ projects: [], sessions: [], loaded: false, partial: false });

/**
 * Derives a `ProjectOverview` directly from the shared multi-computer connection pool
 * (plus offline MMKV snapshot fallback), avoiding duplicate connections or polling loops.
 */
export function projectOverviewFromPool(
  computer: Computer,
  connection: Connection | undefined,
  offlineSnapshot: ClientSnapshot | undefined,
  signedIn: boolean,
  pendingAcquire = false,
): ProjectOverview {
  if (computer.kind === "relay" && computer.machine.via === "account" && !signedIn) {
    return {
      ...emptyOverview(),
      error: localText({
        zh: "登录对应账号后可查看这台电脑的项目",
        en: "Sign in to its account to see this computer's projects",
        ja: "対応するアカウントでサインインすると、このコンピュータのプロジェクトを表示できます",
      }),
    };
  }
  if (connection) {
    const state = connection.store.getState();
    if (state.status === "locked") {
      return {
        ...emptyOverview(),
        error: localText({
          zh: "请先输入这台电脑的访问密码",
          en: "Enter this computer's access password first",
          ja: "先にこのコンピュータのアクセスパスワードを入力してください",
        }),
      };
    }
    const sessions = Object.values(state.sessions);
    const reconnecting = state.status === "reconnecting" || state.status === "stopped";
    return {
      projects: state.projects,
      sessions,
      loaded: state.sessionsLoaded,
      partial: state.sessionsNextBefore !== undefined,
      error:
        state.sessionsError ??
        (reconnecting
          ? state.sessionsLoaded
            ? localText({
                zh: "连接已中断，正在恢复；以下为上次读取的项目",
                en: "Connection lost, reconnecting. Showing projects from the last load.",
                ja: "接続が切れたため再接続中です。前回読み込んだプロジェクトを表示しています",
              })
            : localText({
                zh: "正在重新连接电脑…",
                en: "Reconnecting to the computer…",
                ja: "コンピュータに再接続中…",
              })
          : undefined),
    };
  }
  if (pendingAcquire) {
    return offlineSnapshot
      ? {
          projects: offlineSnapshot.projects,
          sessions: offlineSnapshot.sessions,
          loaded: true,
          partial: Boolean(offlineSnapshot.sessionsNextBefore),
        }
      : emptyOverview();
  }
  if (computer.kind === "relay" && computer.machine.locked) {
    return {
      ...emptyOverview(),
      error: localText({
        zh: "请先输入这台电脑的访问密码",
        en: "Enter this computer's access password first",
        ja: "先にこのコンピュータのアクセスパスワードを入力してください",
      }),
    };
  }
  if (offlineSnapshot) {
    return {
      projects: offlineSnapshot.projects,
      sessions: offlineSnapshot.sessions,
      loaded: true,
      partial: offlineSnapshot.sessionsNextBefore !== undefined,
      error: localText({
        zh: "电脑离线，以下为上次缓存的项目",
        en: "Computer offline. Showing cached projects.",
        ja: "コンピュータがオフラインです。前回キャッシュしたプロジェクトを表示しています",
      }),
    };
  }
  return {
    ...emptyOverview(),
    error: localText({
      zh: "电脑离线，连接后可查看项目",
      en: "Computer offline. Connect to see projects.",
      ja: "コンピュータがオフラインです。接続するとプロジェクトを表示できます",
    }),
  };
}

/** Read-only project summaries never replace the selected computer or start media streams. */
export function useProjectOverview(computer: Computer, enabled: boolean): ProjectOverview {
  const accountId = useAccount((state) => state.session?.userId);
  const identity = JSON.stringify([accountId, computer.key, computer.kind === "relay" ? computer.machine.signKey : computer.url]);
  const [snapshot, setSnapshot] = useState<{ identity: string; overview: ProjectOverview }>(() => ({ identity, overview: emptyOverview() }));
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let close: (() => void) | undefined;
    const update = (change: (current: ProjectOverview) => ProjectOverview) => {
      if (!disposed) setSnapshot((current) => ({ identity, overview: change(current.identity === identity ? current.overview : emptyOverview()) }));
    };
    const start = () => {
      if (close || disposed || AppState.currentState === "background") return;
      // Account discovery may still be finishing sign-out while its old rows are removed.
      if (computer.kind === "relay" && computer.machine.via === "account" && !accountId) {
        update(() => ({ ...emptyOverview(), error: localText({ zh: "登录对应账号后可查看这台电脑的项目", en: "Sign in to its account to see this computer's projects", ja: "対応するアカウントでサインインすると、このコンピュータのプロジェクトを表示できます" }) }));
        return;
      }
      if (computer.kind === "relay" && !computer.machine.online) {
        update(() => ({ ...emptyOverview(), error: localText({ zh: "电脑离线，连接后可查看项目", en: "Computer offline. Connect to see projects.", ja: "コンピュータがオフラインです。接続するとプロジェクトを表示できます" }) }));
        return;
      }
      const link = computer.kind === "direct"
        ? new HostLink({ url: computer.url, createSocket, lazyImages: true, accessToken: accessToken(computer) })
        : new HostLink({
          url: computer.key,
          createSocket: () => new TunnelSocket(relayFor(computer.gateway), deviceIdentity(), computer.machine, { codec: mobileChannelCodec() }),
          lazyImages: true,
          accessToken: accessToken(computer),
        });
      let stopped = false;
      let refreshing = false;
      const duringRefresh = new Map<string, SessionSummary>();
      const refresh = async () => {
        if (refreshing || stopped) return;
        refreshing = true;
        duringRefresh.clear();
        try {
          const [projects, sessions] = await Promise.all([
            link.call("projects.list", { limit: 200 }, 15_000),
            link.call("sessions.list", { limit: 200 }, 15_000),
          ]);
          if (!stopped) {
            // A live summary may arrive after the snapshot was read but before its response.
            const latest = new Map(sessions.sessions.map((session) => [session.id, session]));
            for (const [id, session] of duringRefresh) latest.set(id, session);
            const next = { projects: projects.projects, sessions: [...latest.values()], loaded: true, partial: sessions.nextBefore !== undefined || projects.projects.length === 200 };
            update(() => next);
          }
        } catch (error) {
          if (!stopped) update((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) }));
        } finally {
          refreshing = false;
        }
      };
      const removeOnline = link.onOnline(() => void refresh());
      const removeStatus = link.onStatus((status) => {
        if (stopped) return;
        if (status === "locked") update(() => ({ ...emptyOverview(), error: localText({ zh: "请先输入这台电脑的访问密码", en: "Enter this computer's access password first", ja: "先にこのコンピュータのアクセスパスワードを入力してください" }) }));
        else if (status === "reconnecting") update((current) => ({ ...current, error: current.loaded
          ? localText({ zh: "连接已中断，正在恢复；以下为上次读取的项目", en: "Connection lost, reconnecting. Showing projects from the last load.", ja: "接続が切れたため再接続中です。前回読み込んだプロジェクトを表示しています" })
          : localText({ zh: "正在重新连接电脑…", en: "Reconnecting to the computer…", ja: "コンピュータに再接続中…" }) }));
      });
      const removeSummary = link.onSummary((summary) => {
        if (stopped) return;
        if (refreshing) duringRefresh.set(summary.id, summary);
        update((current) => ({ ...current, sessions: [summary, ...current.sessions.filter((session) => session.id !== summary.id)] }));
      });
      const timer = setInterval(() => void refresh(), 30_000);
      close = () => {
        stopped = true;
        clearInterval(timer);
        removeOnline();
        removeStatus();
        removeSummary();
        link.stop();
        close = undefined;
      };
      update((current) => ({ ...current, error: undefined }));
      link.start();
      void refresh();
    };
    start();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") start();
      else if (state === "background") close?.();
    });
    return () => {
      disposed = true;
      close?.();
      subscription.remove();
    };
  }, [computer, enabled, identity, accountId]);
  return snapshot.identity === identity ? snapshot.overview : emptyOverview();
}
