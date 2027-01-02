import { sessionSubagents, subagentDisplay } from "@linkshell/client-core";
import type { BackgroundTask, SubagentInfo } from "@linkshell/wire";
import { router, useLocalSearchParams } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View, type ColorValue } from "react-native";
import { Text } from "@/components/fixed-text";
import { AdaptiveGrid, usePageInsets } from "@/components/adaptive-page";
import { SheetHeader } from "@/components/sheet-header";
import { Icon } from "@/components/icon";
import { PressableFeedback } from "@/components/pressable-feedback";
import { EmptyState, LoadingState } from "@/components/state-views";
import { StatusDot } from "@/components/status";
import { SubagentGlyph } from "@/components/subagent-glyph";
import { taskStatus } from "@/components/background-tasks";
import { SectionHeader } from "@/components/section-header";
import { SwarmLiveBar } from "@/components/swarm/swarm-banner";
import { WorkflowCardContent } from "@/components/workflow";
import { useActions, useClient } from "@/lib/client";
import { duration, relativeTime } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { useNow } from "@/lib/use-now";
import { useSwarmProbe } from "@/lib/use-swarm";
import { colors } from "@/theme/colors";
import { listLayout, type } from "@/theme/type";

/** Its own once-a-second clock, so a running sub-agent re-renders only this text, not the whole list. */
function RunningFor({ startedAt }: { startedAt: number }) {
  const now = useNow(1000);
  const { pick } = useLocale();
  const elapsed = duration(now - startedAt);
  return <>{pick({ zh: `已运行 ${elapsed}`, en: `Running ${elapsed}`, ja: `実行中 ${elapsed}` })}</>;
}

const TEXT_EDGE = listLayout.icon + listLayout.gap;
/** Finished tasks shown before the rest fold behind a button, when nothing runs. */
const SHOWN_ENDED = 5;

/**
 * The one row of this sheet, for a task and for a sub-agent alike: a mark in the icon column on
 * the title's first line, the title, what it is about, then its state. The hairline starts at
 * the text.
 */
function ListRow({ leading, indent = 0, title, detail, state, stateColor = colors.secondaryLabel, live, last, onPress, accessibilityLabel, accessibilityHint }: {
  leading: ReactNode;
  indent?: number;
  title: string;
  detail?: string;
  state: ReactNode;
  stateColor?: ColorValue;
  live: boolean;
  last: boolean;
  onPress: () => void;
  accessibilityLabel: string;
  accessibilityHint?: string;
}) {
  return (
    <PressableFeedback onPress={onPress} accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityHint={accessibilityHint}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: listLayout.gap, paddingVertical: 12, paddingLeft: indent }}>
        <View style={{ width: listLayout.icon, height: type.subhead.lineHeight, alignItems: "center", justifyContent: "center" }}>{leading}</View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={2} style={[type.subhead, { color: colors.label, fontWeight: "500" }]}>{title}</Text>
          {detail ? <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>{detail}</Text> : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            {live ? <StatusDot /> : null}
            <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: live ? colors.running : stateColor, fontVariant: ["tabular-nums"] }]}>{state}</Text>
          </View>
        </View>
        <View style={{ height: type.subhead.lineHeight, justifyContent: "center" }}>
          <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.quaternaryLabel} weight="semibold" />
        </View>
      </View>
      {last ? null : <View style={{ position: "absolute", left: indent + TEXT_EDGE, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />}
    </PressableFeedback>
  );
}

const Row = memo(function Row({ sessionId, entry, depth, last, now, onOpen }: { sessionId: string; entry: SubagentInfo; depth: number; last: boolean; now: number; onOpen: (entry: SubagentInfo) => void }) {
  const { pick, t, locale } = useLocale();
  const failed = entry.failed === true;
  const paused = pick({ zh: "已暂停", en: "Paused", ja: "一時停止中" });
  const outcome = entry.state === "unknown" ? pick({ zh: "结果待确认", en: "Unconfirmed", ja: "結果未確認" }) : entry.state === "stopped" ? pick({ zh: "已停止", en: "Stopped", ja: "停止済み" }) : entry.state === "paused" ? paused : failed ? pick({ zh: "失败", en: "Failed", ja: "失敗" }) : t("session.completed");
  const state = entry.running
    ? entry.state === "paused" ? paused : <RunningFor startedAt={entry.startedAt} />
    : `${outcome} · ${relativeTime(entry.endedAt ?? entry.startedAt, now)}`;
  const onPress = useCallback(() => onOpen(entry), [onOpen, entry]);
  const { title: primaryTitle, role: roleTag } = subagentDisplay({ name: entry.name, agentType: entry.agentType, task: entry.task }, locale);
  const secondaryTask = entry.task && entry.task.trim().split("\n", 1)[0]?.trim() !== primaryTitle ? entry.task : undefined;
  return (
    <ListRow
      leading={<SubagentGlyph sessionId={sessionId} toolCallId={entry.toolCallId} size={listLayout.icon} />}
      indent={Math.min(depth, 4) * 14}
      title={depth > 0 ? `↳ ${primaryTitle}` : primaryTitle}
      detail={secondaryTask}
      // A sub-agent that failed is said plainly, unlike a single step of its work.
      stateColor={failed ? colors.danger : colors.secondaryLabel}
      state={<>{roleTag ? <Text style={{ color: colors.secondaryLabel }}>{roleTag} · </Text> : null}{state}</>}
      live={entry.running}
      last={last}
      onPress={onPress}
      accessibilityLabel={[primaryTitle, secondaryTask, entry.running ? t("session.running") : outcome].filter(Boolean).join(pick({ zh: "，", en: ", ", ja: "、" }))}
      accessibilityHint={pick({ zh: "查看这个子智能体的全部过程", en: "Shows everything this subagent did", ja: "このサブエージェントの全過程を表示" })}
    />
  );
});

/** Background tasks: the running ones, then the finished ones, which fold away when there are many. */
function Tasks({ sessionId, tasks }: { sessionId: string; tasks: BackgroundTask[] }) {
  const [open, setOpen] = useState(false);
  const { pick } = useLocale();
  const now = useNow(tasks.some((task) => task.state === "running") ? 1000 : 30_000);
  const live = tasks.filter((task) => task.state === "running");
  const ended = tasks.filter((task) => task.state !== "running");
  // Without running ones the newest few stay in view: a long session leaves thousands of finished commands.
  const keep = live.length > 0 ? 0 : SHOWN_ENDED;
  const foldable = ended.length > Math.max(keep, 1);
  const hidden = ended.length - keep;
  const shown = [...live, ...(!foldable || open ? ended : ended.slice(0, keep))];
  return (
    <View>
      {shown.map((task, index) => (
        <ListRow
          key={task.id}
          leading={<Icon sf="terminal" md="terminal" size={18} color={colors.secondaryLabel} />}
          title={task.title}
          detail={task.summary}
          // A command that failed is a neutral record, as a failed step is in the conversation.
          state={`${task.kind === "monitor" ? "Monitor" : "Shell"} · ${taskStatus[task.state]} · ${duration(Math.max(0, (task.endedAt ?? now) - task.startedAt))}`}
          live={task.state === "running"}
          last={index === shown.length - 1 && !foldable}
          onPress={() => router.push({ pathname: "/session/[id]/task/[task]", params: { id: sessionId, task: task.id } })}
          accessibilityLabel={`${task.title}${pick({ zh: "，", en: ", ", ja: "、" })}${taskStatus[task.state]}`}
        />
      ))}
      {foldable ? (
        <PressableFeedback feedback="button" onPress={() => setOpen(!open)} accessibilityRole="button" accessibilityState={{ expanded: open }}
          style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: TEXT_EDGE }}>
          <Text style={[type.subhead, { flexShrink: 1, color: colors.accent }]}>{open
            ? pick({ zh: `收起其他 ${hidden} 个任务`, en: `Hide ${hidden} other tasks`, ja: `他の ${hidden} 件を閉じる` })
            : pick({ zh: `查看其他 ${hidden} 个任务`, en: `Show ${hidden} other tasks`, ja: `他の ${hidden} 件を表示` })}</Text>
          <Icon sf={open ? "chevron.up" : "chevron.down"} md={open ? "expand_less" : "expand_more"} size={12} color={colors.quaternaryLabel} weight="semibold" />
        </PressableFeedback>
      ) : null}
    </View>
  );
}

/**
 * The session's sub-agents, newest first: the ones still working and the ones
 * that finished long ago, without scrolling back to where each was started.
 */
export function SubagentsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = usePageInsets();
  const { pick } = useLocale();
  const { loadSubagents, loadTasks } = useActions();
  const records = useClient((state) => state.tasks[id]);
  const taskCounts = useClient((state) => state.sessions[id]?.tasks);
  const tasks = useMemo(() => Object.values(records ?? {}).sort((a, b) => b.startedAt - a.startedAt), [records]);
  const subagentRecords = useClient((state) => state.subagents[id]);
  const timelineItems = useClient((state) => state.views[id]?.items);
  // The computer's list and what the timeline already shows, as one: the count above the composer is counted from the same entries.
  const listed = useMemo(() => {
    const entries = sessionSubagents(timelineItems ? { items: timelineItems } : undefined, subagentRecords);
    return subagentRecords || entries.length ? entries : undefined;
  }, [subagentRecords, timelineItems]);
  const workflows = useClient((state) => state.workflows[id]);
  const runs = useMemo(() => Object.values(workflows ?? {}).sort((a, b) => b.startedAt - a.startedAt), [workflows]);
  // Keep parent → child hierarchy visible for Boost / Teamwork / Swarm trees while surfacing running branches first.
  const list = useMemo(() => {
    if (!listed) return undefined;
    const byId = new Map(listed.map((entry) => [entry.toolCallId, entry]));
    const visible = listed.filter((entry) => {
      const visited = new Set<string>();
      let current: SubagentInfo | undefined = entry;
      while (current && !visited.has(current.toolCallId)) {
        if (current.workflow || workflows?.[current.toolCallId]) return false;
        visited.add(current.toolCallId);
        current = current.parentToolCallId ? byId.get(current.parentToolCallId) : undefined;
      }
      return true;
    });
    const visibleIds = new Set(visible.map((e) => e.toolCallId));
    const childrenByParent = new Map<string, SubagentInfo[]>();
    const roots: SubagentInfo[] = [];
    for (const entry of visible) {
      if (entry.parentToolCallId && visibleIds.has(entry.parentToolCallId)) {
        const siblings = childrenByParent.get(entry.parentToolCallId) ?? [];
        siblings.push(entry);
        childrenByParent.set(entry.parentToolCallId, siblings);
      } else {
        roots.push(entry);
      }
    }
    const branchRunning = (entry: SubagentInfo, seen = new Set<string>()): boolean => {
      if (entry.running) return true;
      if (seen.has(entry.toolCallId)) return false;
      seen.add(entry.toolCallId);
      return (childrenByParent.get(entry.toolCallId) ?? []).some((child) => branchRunning(child, seen));
    };
    const sortGroup = (group: SubagentInfo[]) =>
      [...group].sort((a, b) => Number(branchRunning(b)) - Number(branchRunning(a)) || b.startedAt - a.startedAt);
    const ordered: { entry: SubagentInfo; depth: number }[] = [];
    const emitted = new Set<string>();
    const walk = (entry: SubagentInfo, depth: number) => {
      if (emitted.has(entry.toolCallId)) return;
      emitted.add(entry.toolCallId);
      ordered.push({ entry, depth });
      for (const child of sortGroup(childrenByParent.get(entry.toolCallId) ?? [])) {
        walk(child, depth + 1);
      }
    };
    for (const root of sortGroup(roots)) walk(root, 0);
    return ordered;
  }, [listed, workflows]);
  const counts = useClient((state) => state.sessions[id]?.subagents);
  const online = useClient((state) => state.status === "online");
  const focused = useIsFocused();
  const swarm = useSwarmProbe(id, { enabled: Boolean(online && focused) });
  const [error, setError] = useState<string | null>(null);
  // Finished rows' relative times only; running rows keep their own second clock (RunningFor).
  const now = useNow(30_000);

  // (Again) whenever one starts or finishes.
  useEffect(() => {
    if (!online) return;
    setError(null);
    Promise.all([loadSubagents(id), loadTasks(id)]).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  }, [loadSubagents, loadTasks, id, online, counts?.total, counts?.running, taskCounts?.total, taskCounts?.running]);

  const open = useCallback((entry: SubagentInfo) => {
    haptics.selection();
    router.push({ pathname: "/session/[id]/agent/[call]", params: { id, call: entry.toolCallId } });
  }, [id]);

  return (
    <View style={{ flex: 1 }}>
      <SheetHeader title={tasks.length ? pick({ zh: "后台任务与 Agent", en: "Tasks & Agents", ja: "タスクとサブエージェント" }) : runs.length ? pick({ zh: "Agent 与工作流", en: "Agents & Workflows", ja: "サブエージェントとワークフロー" }) : pick({ zh: "子智能体", en: "Subagents", ja: "サブエージェント" })} />
      {/* Wrapped: a sheet stretches a scroll view that's a direct child of the screen over the whole sheet. */}
      <View style={{ flex: 1, overflow: "hidden" }}>
        <ScrollView contentInsetAdjustmentBehavior="never" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: listLayout.inset, paddingBottom: insets.bottom + 24 }}>
          {swarm ? (
            <View style={{ marginTop: 12 }}>
              <SwarmLiveBar sessionId={id} swarm={swarm} insetHorizontal={0} />
            </View>
          ) : null}
          {/* Each group under its own title, with how many it holds. */}
          {tasks.length ? (
            <View>
              <SectionHeader title={pick({ zh: "后台任务", en: "Background Tasks", ja: "バックグラウンドタスク" })} count={tasks.length} />
              <Tasks sessionId={id} tasks={tasks} />
            </View>
          ) : null}
          {runs.length ? (
            <View>
              <SectionHeader title={pick({ zh: "工作流", en: "Workflows", ja: "ワークフロー" })} count={runs.length} />
              <View style={{ paddingTop: 4 }}><AdaptiveGrid>{runs.map((record) => <WorkflowCardContent key={record.toolCallId} record={record} sessionId={id} />)}</AdaptiveGrid></View>
            </View>
          ) : null}
          {!list ? (
            error ? (
              <EmptyState icon={{ sf: "exclamationmark.triangle", md: "warning" }} title={pick({ zh: "读取失败", en: "Couldn't load", ja: "読み込めませんでした" })} message={error} />
            ) : (
              <LoadingState label={pick({ zh: "正在读取…", en: "Loading…", ja: "読み込み中…" })} />
            )
          ) : list.length === 0 ? (
            runs.length || tasks.length ? null : <EmptyState icon={{ sf: "square.stack.3d.up", md: "layers" }} title={pick({ zh: "这个会话没有子智能体", en: "No subagents in this session", ja: "このセッションにサブエージェントはいません" })} message={pick({ zh: "Agent 把任务分给子智能体后，会列在这里。", en: "When the agent hands work to subagents, they appear here.", ja: "Agent がサブエージェントに作業を任せると、ここに表示されます。" })} />
          ) : (
            <View>
              <SectionHeader title={pick({ zh: "子智能体", en: "Subagents", ja: "サブエージェント" })} count={list.length} />
              {list.map(({ entry, depth }, index) => (
                <Row key={entry.toolCallId} sessionId={id} entry={entry} depth={depth} last={index === list.length - 1} now={now} onOpen={open} />
              ))}
            </View>
          )}
        </ScrollView>
      </View>
    </View>
  );
}
