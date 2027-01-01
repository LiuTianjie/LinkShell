import { LegendList } from "@legendapp/list/react-native";
import type { SessionSummary } from "@linkshell/wire";
import { useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { usePageInsets } from "@/components/adaptive-page";
import { SessionRow, positionOf } from "@/components/session-row";
import { EmptyState, LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { useActions, useClient, useConnection, useRetainedComputers } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { listComputers, useComputers } from "@/lib/computers";
import { effectiveHomeScope, useHomeScope } from "@/lib/home-sort-store";
import { describeActionError, useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { listLayout } from "@/theme/type";

interface ArchivedEntry {
  key: string;
  computerKey: string;
  computerName?: string;
  session: SessionSummary;
}

/** Archived sessions: out of the way, one long-press from coming back. */
export function ArchivedScreen() {
  const insets = usePageInsets();
  const { pick, t } = useLocale();
  const params = useLocalSearchParams<{ scope?: string }>();
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const names = useComputerNames((state) => state.names);
  const computers = useMemo(() => listComputers({ saved, live, lanHosts }), [saved, live, lanHosts]);
  const homeScope = useHomeScope();
  const allScope =
    computers.length > 1 &&
    (params.scope === "all" || (params.scope !== "current" && effectiveHomeScope(homeScope, computers.length) === "all"));

  const { computer } = useConnection();
  const sessionsById = useClient((state) => state.sessions);
  const { loadArchived } = useActions();
  const [loaded, setLoaded] = useState(false);
  const status = useClient((state) => state.status);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const retained = useRetainedComputers(computers, allScope, "metadata");
  const online = status === "online";
  const nextBefore = useClient((state) => state.archivedNextBefore);
  const paging = useRef(false);

  // Ignore stale results if the selected computer changes during a retry.
  useEffect(() => {
    if (allScope || !online) return;
    let active = true;
    setError(null);
    setLoaded(false);
    loadArchived().then(
      () => { if (active) setLoaded(true); },
      (reason: unknown) => { if (active) setError(describeActionError(reason)); },
    );
    return () => { active = false; };
  }, [allScope, loadArchived, online, computer.key, retry]);

  // All-computers archived loading across every online retained connection.
  const loadedArchiveKeysRef = useRef<Set<string>>(new Set());
  const [allLoadedCount, setAllLoadedCount] = useState(0);
  useEffect(() => {
    if (!allScope) return;
    const onlineConnections = Object.entries(retained.connections).filter(
      ([, conn]) => conn.store.getState().status === "online",
    );
    for (const [key, conn] of onlineConnections) {
      if (loadedArchiveKeysRef.current.has(key)) continue;
      loadedArchiveKeysRef.current.add(key);
      void conn.store
        .getState()
        .loadArchived()
        .catch(() => {
          loadedArchiveKeysRef.current.delete(key);
        })
        .finally(() => setAllLoadedCount((value) => value + 1));
    }
  }, [allScope, retained.connections, retained.version]);

  const archived = useMemo<ArchivedEntry[]>(() => {
    if (!allScope) {
      return Object.values(sessionsById)
        .filter((session) => session.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((session) => ({
          key: session.id,
          computerKey: computer.key,
          session,
        }));
    }
    const entries: ArchivedEntry[] = [];
    for (const item of computers) {
      const conn = retained.connections[item.key];
      const state = conn?.store.getState();
      if (state?.status === "locked") continue;
      const list = state ? Object.values(state.sessions) : (retained.offlineSnapshots[item.key]?.sessions ?? []);
      const name = computerDisplayName(item, names);
      for (const session of list) {
        if (!session.archived) continue;
        entries.push({
          key: `${item.key}:${session.id}`,
          computerKey: item.key,
          computerName: name,
          session,
        });
      }
    }
    return entries.sort((a, b) => b.session.updatedAt - a.session.updatedAt);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `retained.version` tracks store updates across pooled computers.
  }, [allScope, sessionsById, computer.key, computers, retained.connections, retained.offlineSnapshots, retained.version, names]);

  const allAnyOnline = useMemo(
    () => Object.values(retained.connections).some((conn) => conn.store.getState().status === "online"),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `retained.version` tracks connection status transitions.
    [retained.connections, retained.version],
  );
  const allHasMore = useMemo(
    () =>
      Object.values(retained.connections).some(
        (conn) => conn.store.getState().status === "online" && conn.store.getState().archivedNextBefore !== undefined,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `retained.version` tracks cursor changes.
    [retained.connections, retained.version],
  );

  // A page is the newest sessions of every kind, so one can hold few archived ones or none:
  // keep going while the screen isn't full, and on from there as the list is scrolled.
  const more = useCallback(() => {
    if (paging.current) return;
    if (allScope) {
      const targets = Object.values(retained.connections).filter(
        (conn) => conn.store.getState().status === "online" && conn.store.getState().archivedNextBefore !== undefined,
      );
      if (targets.length === 0) return;
      paging.current = true;
      void Promise.allSettled(
        targets.map((conn) => conn.store.getState().loadArchived(conn.store.getState().archivedNextBefore)),
      ).finally(() => {
        paging.current = false;
      });
      return;
    }
    if (!online || !loaded || nextBefore === undefined) return;
    paging.current = true;
    void loadArchived(nextBefore).catch(() => undefined).finally(() => { paging.current = false; });
  }, [allScope, retained.connections, loadArchived, loaded, nextBefore, online]);

  useEffect(() => {
    if (archived.length < 20) more();
  }, [archived.length, more, allLoadedCount]);

  const stillLoading = allScope
    ? allAnyOnline && archived.length === 0 && (allLoadedCount === 0 || allHasMore)
    : !loaded || nextBefore !== undefined;

  const renderArchived = useCallback(({ item, index }: { item: ArchivedEntry; index: number }) => (
    <SessionRow
      session={item.session}
      computerKey={allScope ? item.computerKey : undefined}
      computerName={item.computerName}
      position={positionOf(index, archived.length)}
    />
  ), [allScope, archived.length]);

  const archiveLabel = pick({ zh: "归档的会话", en: "archived sessions", ja: "アーカイブ済みのセッション" });
  const archiveContent = stillLoading ? (
    <LoadingState label={pick({ zh: "正在读取…", en: "Loading…", ja: "読み込み中…" })} />
  ) : (
    <EmptyState icon={{ sf: "archivebox", md: "archive" }} title={pick({ zh: "没有归档的会话", en: "No archived sessions", ja: "アーカイブ済みのセッションはありません" })} message={pick({ zh: "长按会话可以归档，归档后不会出现在首页。", en: "Long-press a session to archive it. Archived sessions leave the home page.", ja: "セッションを長押しするとアーカイブできます。アーカイブするとホームに表示されなくなります。" })} />
  );

  return (
    // One column of sessions, as wide as the Computers tab's: on an iPad the rows ran 808 pt.
    <View style={{ flex: 1, width: "100%", maxWidth: 720, alignSelf: "center" }}>
    <LegendList<ArchivedEntry>
      onEndReached={more}
      onEndReachedThreshold={0.5}
      data={archived}
      keyExtractor={(entry) => entry.key}
      renderItem={renderArchived}
      estimatedItemSize={64}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingHorizontal: listLayout.inset, paddingTop: 8, paddingBottom: Math.max(16, insets.bottom + 16) }}
      style={{ flex: 1, backgroundColor: colors.background }}
      ListEmptyComponent={
        !allScope && status === "locked" ? (
          <LockedComputer />
        ) : (allScope ? !allAnyOnline : unreachable(status) || status === "idle") ? (
          <WaitingForComputer what={archiveLabel} />
        ) : !allScope && error ? (
          <EmptyState icon={{ sf: "exclamationmark.triangle", md: "warning" }} title={pick({ zh: "读取失败", en: "Couldn't load", ja: "読み込めませんでした" })} message={error} action={online ? { title: t("common.retry"), onPress: () => setRetry((n) => n + 1) } : undefined} />
        ) : archiveContent
      }
    />
    </View>
  );
}
