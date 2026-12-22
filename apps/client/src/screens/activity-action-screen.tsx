import { router, useIsFocused, useLocalSearchParams, useNavigation } from "expo-router";
import { CommonActions } from "expo-router/react-navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { consumeNativeLiveActivityAction, pendingNativeLiveActivityActionId, type LiveActivityAction } from "../../modules/link-layout";
import { EmptyState, LoadingState } from "@/components/state-views";
import { useActions, useClient, useConnection, useSessionSubscription } from "@/lib/client";
import { lanHostDisplayName, lanHostUrl, listComputers, useComputers } from "@/lib/computers";
import { isLiveActivityActionCurrent } from "@/lib/live-activity-actions";
// Not `useLocale`: this screen's tests render it with only the core React hooks.
import { localText } from "@/lib/locale-text";
import { activityEntries, activityRoute, activityDetailStack, type ActivityFilter, type ActivityRoute } from "@/lib/live-activity-navigation";
import { useTerminals } from "@/lib/terminals";
import { useNow } from "@/lib/use-now";
import { Text } from "@/components/fixed-text";
import { SessionRow, positionOf } from "@/components/session-row";
import { TerminalRow } from "@/components/terminal-row";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";

export interface ActivityNavRoute {
  name: string;
  key?: string;
  params?: Record<string, unknown>;
}

function routeActionId(route: ActivityNavRoute | undefined): string | undefined {
  if (!route || route.name !== "activity") return undefined;
  const raw = route.params?.action;
  return (Array.isArray(raw) ? raw[0] : typeof raw === "string" ? raw : undefined)?.trim() || undefined;
}

/** Finds a newer Live Activity action stacked above `currentActionId` so action A never wipes action B. */
export function findNewerQueuedActivityAction(
  routes: readonly ActivityNavRoute[],
  currentActionId?: string,
): string | undefined {
  if (!currentActionId) return undefined;
  const currentIndex = routes.findIndex((route) => routeActionId(route) === currentActionId);
  if (currentIndex < 0) return undefined;
  for (let i = routes.length - 1; i > currentIndex; i -= 1) {
    const candidate = routeActionId(routes[i]);
    if (candidate && candidate !== currentActionId) return candidate;
  }
  return undefined;
}

/** True when finishing `currentActionId` must NOT reset the navigation stack. */
export function shouldDeferActionCompletionReset(
  routes: readonly ActivityNavRoute[],
  currentActionId?: string,
): boolean {
  if (!currentActionId) return false;
  const currentIndex = routes.findIndex((route) => routeActionId(route) === currentActionId);
  // If this action screen is already gone from the stack, a newer navigation owns the stack.
  if (currentIndex < 0) return true;
  return findNewerQueuedActivityAction(routes, currentActionId) !== undefined;
}

export function ActivityActionScreen() {
  const params = activityRoute(useLocalSearchParams());
  return <ActivitySelection key={JSON.stringify(params)} {...params} />;
}

function ActivitySelection(params: ActivityRoute) {
  const navigation = useNavigation("/");
  const [selection, setSelection] = useState<LiveActivityAction | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  // Effect replay can read the same result, but a later visit cannot replay a choice.
  const selectionRead = useRef<Promise<LiveActivityAction | null> | null>(null);
  const started = useRef(false);
  const expired = useRef(false);
  const focused = useIsFocused();
  const sessionId = selection?.sessionId ?? params.session ?? "";
  const { computer, link } = useConnection();
  const computerKey = selection?.computerKey ?? params.computer ?? (params.action ? "" : computer.key);
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const online = useClient((state) => state.status === "online");
  const sessionsSynced = useClient((state) => state.sessionsSynced);
  const ready = useClient((state) => Boolean(state.ready[sessionId]));
  const session = useClient((state) => state.sessions[sessionId]);
  const detail = useCallback((kind: "session" | "terminal", id: string) => {
    navigation.dispatch(CommonActions.reset(activityDetailStack(navigation.getState()?.routes ?? [], kind, id)));
  }, [navigation]);
  const completeAction = useCallback(async (targetSessionId: string) => {
    const routes = (navigation.getState()?.routes ?? []) as readonly ActivityNavRoute[];
    if (shouldDeferActionCompletionReset(routes, params.action)) return;
    const queuedActionId = await pendingNativeLiveActivityActionId().catch(() => null);
    if (queuedActionId && queuedActionId !== params.action) {
      router.replace({ pathname: "/activity", params: { action: queuedActionId } });
      return;
    }
    const latestRoutes = (navigation.getState()?.routes ?? []) as readonly ActivityNavRoute[];
    if (shouldDeferActionCompletionReset(latestRoutes, params.action)) return;
    detail("session", targetSessionId);
  }, [navigation, params.action, detail]);
  const permissions = useClient((state) => state.views[sessionId]?.permissions);
  const actions = useActions();
  const connected = computer.key === computerKey;
  const list = !params.action && !params.session && !params.terminal;
  useSessionSubscription(sessionId, Boolean(selection && connected && online && focused && (!sessionsSynced || session)));

  useEffect(() => {
    if (!params.action) return;
    let cancelled = false;
    selectionRead.current ??= consumeNativeLiveActivityAction(params.action);
    void selectionRead.current.then((action) => {
      if (cancelled) return;
      if (action) setSelection(action);
      else setError(localText({ zh: "这个操作已处理或已过期，请从实时活动重新打开。", en: "This action was already handled or has expired. Open it again from the Live Activity.", ja: "この操作は処理済みか期限切れです。ライブアクティビティから開き直してください。" }));
    }).catch(() => { if (!cancelled) setError(localText({ zh: "无法读取选中的操作，请从任务详情处理。", en: "Couldn't read the selected action. Handle it from the task details.", ja: "選択した操作を読み込めませんでした。タスクの詳細から対応してください。" })); });
    return () => { cancelled = true; };
  }, [params.action]);

  useEffect(() => {
    if (!computerKey || connected || !focused) return;
    if (listComputers({ saved, live, lanHosts }).some((item) => item.key === computerKey)) {
      useComputers.getState().select(computerKey);
      return;
    }
    const discovered = lanHosts.find((host) => {
      const url = lanHostUrl(host);
      return Boolean(url && `direct:${url}` === computerKey);
    });
    if (discovered) {
      const url = lanHostUrl(discovered);
      if (url) {
        const key = useComputers.getState().discoverLanHost({
          url,
          name: lanHostDisplayName(discovered),
          machineId: discovered.machineId,
          fingerprint: discovered.fingerprint,
        });
        if (key) useComputers.getState().select(key);
      }
    }
  }, [computerKey, connected, focused, saved, live, lanHosts]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (started.current || (list && connected && online)) return;
      expired.current = true;
      setError(params.action
        ? localText({ zh: "暂时无法连接这台电脑，尚未提交操作。请进入详情后重新选择。", en: "Can't reach this computer right now, so nothing was submitted. Open the details and choose again.", ja: "この PC に接続できないため、操作は送信されていません。詳細を開いて選び直してください。" })
        : localText({ zh: "暂时无法连接这台电脑。请确认电脑在线后重试。", en: "Can't reach this computer right now. Check that it's online and try again.", ja: "この PC に接続できません。オンラインか確認して再試行してください。" }));
    }, 20_000);
    return () => clearTimeout(timer);
  }, [params.action, list, connected, online, attempt]);

  useEffect(() => {
    if (!connected || !focused || started.current || expired.current || error) return;
    if (!params.action) {
      const id = params.session || params.terminal;
      if (id) {
        started.current = true;
        detail(params.session ? "session" : "terminal", id);
      }
      return;
    }
    if (!selection || !online) return;
    // Fail fast ONLY once the current online connection has synced `sessions.list` from the host
    // (never against a cold-start local SQLite snapshot where a brand-new desktop session is absent).
    if (sessionsSynced && !session && !ready) {
      started.current = true;
      setError(localText({ zh: "该会话已不存在，无法提交操作。", en: "This session no longer exists, so the action can't be submitted.", ja: "このセッションは存在しないため、操作を送信できません。" }));
      return;
    }
    if (!ready) return;
    started.current = true;
    if (!isLiveActivityActionCurrent(selection, computer.key, session, permissions)) {
      // Already answered on the computer: discard this stale action, never replay it.
      void completeAction(sessionId);
      return;
    }
    const submit = async () => {
      if (selection.kind === "permission") {
        await actions.respond(sessionId, selection.requestId, selection.optionId);
      } else if (selection.kind === "answer") {
        await actions.answer(sessionId, selection.requestId, [{ id: selection.questionId!, values: [selection.optionId] }]);
      } else {
        const question = session!.asyncQuestions!.find((item) => item.id === selection.requestId)!;
        await actions.answerAsync(sessionId, question, selection.optionId);
      }
      await completeAction(sessionId);
    };
    // An uncertain response is never automatically replayed as another approval.
    void submit().catch(() => setError(localText({ zh: "未能确认操作结果，请打开任务详情查看；不会自动重复提交。", en: "Couldn't confirm the result. Check the task details; it won't be submitted again automatically.", ja: "結果を確認できませんでした。タスクの詳細を確認してください。自動で再送信はしません。" })));
  }, [connected, focused, error, params.action, params.session, params.terminal, selection, online, sessionsSynced, ready,
    computer.key, session, permissions, actions, sessionId, detail, completeAction]);

  if (list && connected && online && !error) return <ActivityTaskList initialFilter={params.filter} />;

  return <View style={{ flex: 1, justifyContent: "center" }}>
    {error ? <EmptyState icon={{ sf: "clock.badge.exclamationmark", md: "info_outline" }} title={localText({ zh: "请查看任务详情", en: "Check the task details", ja: "タスクの詳細を確認" })} message={error}
      action={{ title: connected && sessionId && session ? localText({ zh: "打开详情", en: "Open Details", ja: "詳細を開く" }) : params.action ? localText({ zh: "返回首页", en: "Go Home", ja: "ホームへ" }) : localText({ zh: "重试连接", en: "Reconnect", ja: "再接続" }), onPress: () => {
        if (connected && sessionId && session) detail("session", sessionId);
        else if (params.action) router.replace("/");
        else { expired.current = false; setError(""); setAttempt((value) => value + 1); link.reconnectNow(); }
      } }} />
      : <LoadingState label={!connected || !online
        ? localText({ zh: "正在连接电脑…", en: "Connecting to the computer…", ja: "PC に接続中…" })
        : selection ? localText({ zh: `正在提交“${selection.label}”…`, en: `Submitting “${selection.label}”…`, ja: `「${selection.label}」を送信中…` })
          : localText({ zh: "正在打开任务…", en: "Opening task…", ja: "タスクを開いています…" })} />}
  </View>;
}

// Read at render time, so the chips follow a language change.
const filters = (): Array<[ActivityFilter, string]> => [
  ["all", localText({ zh: "全部活动", en: "All", ja: "すべて" })],
  ["attention", localText({ zh: "需要你", en: "Needs You", ja: "確認待ち" })],
  ["running", localText({ zh: "运行中", en: "Running", ja: "実行中" })],
  ["failed", localText({ zh: "出错", en: "Error", ja: "エラー" })],
  ["completed", localText({ zh: "已完成", en: "Done", ja: "完了" })],
];

function ActivityTaskList({ initialFilter }: { initialFilter: ActivityFilter }) {
  const [filter, setFilter] = useState(initialFilter);
  const [timedOut, setTimedOut] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const actions = useActions();
  const sessions = useClient((state) => state.sessions);
  const loaded = useClient((state) => state.sessionsLoaded);
  const sessionsError = useClient((state) => state.sessionsError);
  const { terminals, loaded: terminalsLoaded, error: terminalsError, retry: retryTerminals } = useTerminals();
  const loading = !loaded || !terminalsLoaded;
  useEffect(() => {
    if (!loading) { setTimedOut(false); return; }
    const timer = setTimeout(() => setTimedOut(true), 20_000);
    return () => clearTimeout(timer);
  }, [loading, attempt]);
  const now = useNow();
  const entries = activityEntries(Object.values(sessions), terminals, filter);
  return <View style={{ flex: 1, backgroundColor: colors.background }}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ padding: 16, gap: 8 }}>
      {filters().map(([value, title]) => <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected: value === filter }} onPress={() => setFilter(value)}
        style={{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 999, backgroundColor: value === filter ? colors.accentSoft : colors.card }}>
        <Text numberOfLines={1} style={[type.subhead, { color: value === filter ? colors.accent : colors.secondaryLabel, fontWeight: "600" }]}>{title}</Text>
      </Pressable>)}
    </ScrollView>
    {loading && (timedOut || sessionsError || terminalsError)
      ? <EmptyState icon={{ sf: "wifi.exclamationmark", md: "wifi_off" }} title={localText({ zh: "暂时无法同步任务", en: "Can't sync tasks", ja: "タスクを同期できません" })} message={localText({ zh: "请确认电脑在线后重试。", en: "Check that the computer is online and try again.", ja: "PC がオンラインか確認して再試行してください。" })}
        action={{ title: localText({ zh: "重新同步", en: "Sync Again", ja: "再同期" }), onPress: () => {
          setTimedOut(false); setAttempt((value) => value + 1); retryTerminals(); void actions.refresh();
        } }} />
      : loading ? <LoadingState label={localText({ zh: "正在同步任务…", en: "Syncing tasks…", ja: "タスクを同期中…" })} /> : entries.length === 0
      ? <EmptyState icon={{ sf: "checkmark.circle", md: "check_circle_outline" }} title={filter === "completed" ? localText({ zh: "还没有已完成的任务", en: "No completed tasks yet", ja: "完了したタスクはまだありません" }) : localText({ zh: "这里的任务已处理完", en: "All caught up", ja: "すべて対応済みです" })} message={localText({ zh: "可以切换分类，或返回首页查看所有会话。", en: "Switch the filter, or go home to see all sessions.", ja: "絞り込みを切り替えるか、ホームですべてのセッションを確認できます。" })} action={{ title: localText({ zh: "返回首页", en: "Go Home", ja: "ホームへ" }), onPress: () => router.replace("/") }} />
      : <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32 }}>
        {entries.map((entry, index) => entry.kind === "session"
          ? <SessionRow key={entry.session.id} session={entry.session} now={now} position={positionOf(index, entries.length)} />
          : <TerminalRow key={entry.terminal.id} terminal={entry.terminal} now={now} position={positionOf(index, entries.length)} />)}
      </ScrollView>}
  </View>;
}
