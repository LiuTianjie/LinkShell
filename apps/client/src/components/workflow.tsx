import { workflowIsLive, type TimelineItem, type WorkflowRecord } from "@linkshell/client-core";
import type { Workflow, WorkflowAgent, WorkflowAgentState } from "@linkshell/wire";
import { router } from "expo-router";
import { memo, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { useClient } from "@/lib/client";
import { compactNumber, duration } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { useNow } from "@/lib/use-now";
import { workflowCounts, workflowCurrentPhase, workflowElapsed, workflowFromTool, workflowGroups, workflowStateText, type WorkflowGroup } from "@/lib/workflows";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Icon } from "./icon";
import { PressableFeedback } from "./pressable-feedback";
import { useTimelineSession } from "./timeline/context";

// English needs "1 agent" / "2 agents"; Chinese and Japanese don't inflect.
const agentsEn = (n: number) => `${n} agent${n === 1 ? "" : "s"}`;

export function openWorkflow(sessionId: string, call: string) {
  haptics.selection();
  router.push({ pathname: "/session/[id]/workflow/[call]", params: { id: sessionId, call } });
}

export function WorkflowMark({ state, size = 16 }: { state?: WorkflowAgentState; size?: number }) {
  if (state === "running") return <ActivityIndicator size="small" color={colors.accent} />;
  // Done is the normal end, grey as the visual system has it; green is for an explicit success.
  if (state === "completed") return <Icon sf="checkmark.circle" md="check_circle" size={size} color={colors.tertiaryLabel} />;
  if (state === "failed") return <Icon sf="exclamationmark.circle.fill" md="error" size={size} color={colors.danger} />;
  // Paused is not waiting on the user: amber is kept for what needs them.
  if (state === "paused") return <Icon sf="pause.circle" md="pause_circle" size={size} color={colors.secondaryLabel} />;
  if (state === "stopped") return <Icon sf="stop.circle" md="stop_circle" size={size} color={colors.secondaryLabel} />;
  return <Icon sf={state === "unknown" ? "questionmark.circle" : "circle.dotted"} md={state === "unknown" ? "help_outline" : "radio_button_unchecked"} size={size} color={colors.tertiaryLabel} />;
}

export function WorkflowSummary({ record, compact = false }: { record: WorkflowRecord; compact?: boolean }) {
  const { workflow } = record;
  const now = useNow(workflowIsLive(workflow) ? 1000 : null);
  const counts = workflowCounts(workflow);
  const phase = workflowCurrentPhase(workflow);
  const elapsed = workflowElapsed(record, now);
  const { pick } = useLocale();
  const starting = pick({ zh: "正在启动", en: "Starting", ja: "起動中" });
  return (
    <View style={{ gap: compact ? 8 : 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon sf="point.3.connected.trianglepath.dotted" md="account_tree" size={16} color={colors.accent} />
        <Text style={[type.caption, { flex: 1, color: colors.secondaryLabel, fontWeight: "600" }]}>{pick({ zh: "工作流", en: "Workflow", ja: "ワークフロー" })}</Text>
        <WorkflowMark state={workflow.state} />
        <Text style={[type.caption, { color: workflow.state === "failed" ? colors.danger : colors.secondaryLabel }]}>
          {workflow.state ? workflowStateText[workflow.state] : starting}
        </Text>
      </View>
      <Text numberOfLines={compact ? 2 : undefined} style={[compact ? type.headline : type.title, { color: colors.label }]}>
        {workflow.name ?? record.task ?? pick({ zh: "工作流", en: "Workflow", ja: "ワークフロー" })}
      </Text>
      {phase && !compact ? <Text numberOfLines={1} style={[type.subhead, { color: colors.accent }]}>{phase}</Text> : null}
      <View style={{ gap: 7 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: 6 }}>
          <Text style={[type.subhead, { color: colors.label, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>{pick({ zh: `已完成 ${counts.completed}`, en: `${counts.completed} done`, ja: `完了 ${counts.completed}` })}</Text>
          <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: `/ 已启动 ${counts.started} 个 Agent`, en: `/ ${agentsEn(counts.started)} started`, ja: `/ 起動済みサブエージェント ${counts.started} 件` })}</Text>
          {counts.failed > 0 ? <Text style={[type.footnote, { color: colors.danger }]}>{pick({ zh: `${counts.failed} 个失败`, en: `${counts.failed} failed`, ja: `失敗 ${counts.failed} 件` })}</Text> : null}
        </View>
        {counts.started > 0 ? (
          <View accessibilityRole="progressbar" accessibilityValue={{ text: pick({ zh: `已完成 ${counts.completed} 个，已启动 ${counts.started} 个 Agent`, en: `${counts.completed} of ${agentsEn(counts.started)} done`, ja: `起動済みサブエージェント ${counts.started} 件中 ${counts.completed} 件完了` }) }} style={{ height: 4, backgroundColor: colors.fillStrong, borderRadius: 2, overflow: "hidden" }}>
            <View style={{ height: 4, width: `${Math.min(100, counts.completed / counts.started * 100)}%`, backgroundColor: workflow.state === "completed" ? colors.secondaryLabel : colors.accent }} />
          </View>
        ) : null}
      </View>
      <Text style={[type.caption, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
        {[
          workflow.tokens !== undefined ? `${compactNumber(workflow.tokens)}${pick({ zh: " Token", en: " tokens", ja: " トークン" })}` : undefined,
          elapsed >= 1000 ? duration(elapsed) : undefined,
          workflow.state === "stopped" && counts.running + counts.paused > 0 ? pick({ zh: `${counts.running + counts.paused} 个 Agent 尚未结束`, en: `${agentsEn(counts.running + counts.paused)} still running`, ja: `未終了のサブエージェント ${counts.running + counts.paused} 件` }) : undefined,
        ].filter(Boolean).join(" · ") || pick({ zh: "等待运行信息", en: "Waiting for run info", ja: "実行情報を待機中" })}
      </Text>
    </View>
  );
}

export const WorkflowAgentRow = memo(function WorkflowAgentRow({ agent, sessionId, compact = false }: { agent: WorkflowAgent; sessionId?: string; compact?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const canOpen = !!sessionId && !!agent.toolCallId;
  const hasResult = !!agent.result;
  const state = workflowStateText[agent.state];
  const { pick } = useLocale();
  const onPress = () => {
    haptics.selection();
    if (canOpen) router.push({ pathname: "/session/[id]/workflow-agent/[call]", params: { id: sessionId!, call: agent.toolCallId! } });
    else setExpanded((value) => !value);
  };
  return (
    <View>
      <Pressable
        disabled={!canOpen && !hasResult}
        onPress={onPress}
        accessibilityRole={canOpen || hasResult ? "button" : undefined}
        accessibilityLabel={`${agent.title}，${state}`}
        accessibilityHint={canOpen ? pick({ zh: "查看 Agent 的完整过程", en: "Shows the agent's full run", ja: "サブエージェントの全過程を表示" }) : hasResult ? pick({ zh: "展开结果", en: "Shows the result", ja: "結果を表示" }) : undefined}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 52, paddingVertical: compact ? 8 : 12, paddingHorizontal: compact ? 0 : 14, backgroundColor: pressed ? colors.fill : undefined, borderRadius: radius.control, borderCurve: "continuous" })}
      >
        <View style={{ width: 20, alignItems: "center" }}><WorkflowMark state={agent.state} /></View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text numberOfLines={2} style={[type.subhead, { color: colors.label, fontWeight: "500" }]}>{agent.title}</Text>
          <Text numberOfLines={1} style={[type.caption, { color: agent.state === "failed" ? colors.danger : colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
            {[state, agent.model, agent.toolCalls !== undefined ? pick({ zh: `${agent.toolCalls} 次工具调用`, en: `${agent.toolCalls} tool call${agent.toolCalls === 1 ? "" : "s"}`, ja: `ツール呼び出し ${agent.toolCalls} 回` }) : undefined,
              agent.tokens !== undefined ? `${compactNumber(agent.tokens)}${pick({ zh: " Token", en: " tokens", ja: " トークン" })}` : undefined,
              agent.durationMs !== undefined ? duration(agent.durationMs) : undefined].filter(Boolean).join(" · ")}
          </Text>
        </View>
        {canOpen || hasResult ? <Icon sf={expanded ? "chevron.down" : "chevron.right"} md={expanded ? "expand_more" : "chevron_right"} size={12} color={colors.tertiaryLabel} /> : null}
      </Pressable>
      {expanded && !canOpen && agent.result ? <Text selectable style={[type.footnote, { color: colors.secondaryLabel, paddingLeft: compact ? 30 : 44, paddingRight: 14, paddingBottom: 12 }]}>{agent.result}</Text> : null}
    </View>
  );
});

export function WorkflowPhaseSection({ group, sessionId }: { group: WorkflowGroup; sessionId: string }) {
  const completed = group.agents.filter((agent) => agent.state === "completed").length;
  const running = group.agents.filter((agent) => agent.state === "running").length;
  const failed = group.agents.filter((agent) => agent.state === "failed").length;
  const [open, setOpen] = useState(() => completed !== group.agents.length || group.agents.length === 0);
  const [visibleCount, setVisibleCount] = useState(12);
  const { pick } = useLocale();
  return (
    <View style={{ gap: 3 }}>
      <Pressable
        onPress={() => { haptics.selection(); setOpen((value) => !value); }}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={pick({ zh: `${group.title}，${group.agents.length} 个 Agent`, en: `${group.title}, ${agentsEn(group.agents.length)}`, ja: `${group.title}、サブエージェント ${group.agents.length} 件` })}
        style={{ flexDirection: "row", alignItems: "center", minHeight: 52, paddingHorizontal: 4, gap: 10 }}
      >
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={[type.headline, { color: colors.label }]}>{group.title}</Text>
          <Text style={[type.caption, { color: failed ? colors.danger : colors.secondaryLabel }]}>
            {[pick({ zh: `${completed} / ${group.agents.length} 已完成`, en: `${completed} / ${group.agents.length} done`, ja: `${completed} / ${group.agents.length} 完了` }), running ? pick({ zh: `${running} 运行中`, en: `${running} running`, ja: `${running} 実行中` }) : undefined, failed ? pick({ zh: `${failed} 失败`, en: `${failed} failed`, ja: `${failed} 失敗` }) : undefined].filter(Boolean).join(" · ")}
          </Text>
        </View>
        <Icon sf={open ? "chevron.down" : "chevron.right"} md={open ? "expand_more" : "chevron_right"} size={13} color={colors.secondaryLabel} />
      </Pressable>
      {open ? (
        <View style={{ borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.card, overflow: "hidden" }}>
          {group.agents.length ? group.agents.slice(0, visibleCount).map((agent, index) => (
            <View key={agent.id}>
              {index > 0 ? <View style={{ height: 0.5, marginLeft: 44, backgroundColor: colors.separator }} /> : null}
              <WorkflowAgentRow agent={agent} sessionId={sessionId} />
            </View>
          )) : <Text style={[type.footnote, { padding: 16, color: colors.tertiaryLabel }]}>{pick({ zh: "暂无 Agent", en: "No agents yet", ja: "サブエージェントはまだいません" })}</Text>}
          {group.agents.length > visibleCount ? (
            <Pressable onPress={() => setVisibleCount((count) => count + 12)} accessibilityRole="button" style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14 }}>
              <Text style={[type.footnote, { color: colors.accent }]}>{pick({ zh: `显示更多（还有 ${group.agents.length - visibleCount} 个）`, en: `Show more (${group.agents.length - visibleCount} left)`, ja: `さらに表示（残り ${group.agents.length - visibleCount} 件）` })}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** A bounded preview; the run's complete roster lives on its own screen. */
export function WorkflowPreview({ workflow, sessionId }: { workflow: Workflow; sessionId?: string }) {
  const groups = workflowGroups(workflow);
  const priority: Record<WorkflowAgentState, number> = { running: 0, failed: 1, paused: 2, pending: 3, unknown: 4, stopped: 5, completed: 6 };
  const shown = new Set([...(workflow.agents ?? [])].sort((a, b) => priority[a.state] - priority[b.state]).slice(0, 3).map((agent) => agent.id));
  return groups.map((group) => {
    const agents = group.agents.filter((agent) => shown.has(agent.id));
    return agents.length ? <View key={group.id}>
      {group.id !== "ungrouped" ? <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontWeight: "600", paddingTop: 6 }]}>{group.title}</Text> : null}
      {agents.map((agent) => <WorkflowAgentRow key={agent.id} agent={agent} sessionId={sessionId} compact />)}
    </View> : null;
  });
}

export const WorkflowCard = memo(function WorkflowCard({ item }: { item: Extract<TimelineItem, { kind: "tool" }> }) {
  const sessionId = useTimelineSession();
  const saved = useClient((state) => sessionId ? state.workflows[sessionId]?.[item.id] : undefined);
  const record = useMemo(() => saved ?? workflowFromTool(item), [saved, item]);
  const counts = workflowCounts(record.workflow);
  const state = record.workflow.state;
  const { pick } = useLocale();
  const stateText = state ? workflowStateText[state] : pick({ zh: "正在启动", en: "Starting", ja: "起動中" });
  const doneText = pick({ zh: `${counts.completed} / ${counts.started} 个 Agent 已完成`, en: `${counts.completed} / ${agentsEn(counts.started)} done`, ja: `サブエージェント ${counts.completed} / ${counts.started} 件完了` });
  const failedText = pick({ zh: `${counts.failed} 个失败`, en: `${counts.failed} failed`, ja: `失敗 ${counts.failed} 件` });
  return (
    <PressableFeedback
      disabled={!sessionId}
      onPress={() => openWorkflow(sessionId!, record.toolCallId)}
      accessibilityRole="button"
      accessibilityLabel={pick({
        zh: `查看工作流：${record.workflow.name ?? record.task}，${stateText}，${doneText}${counts.failed ? `，${failedText}` : ""}`,
        en: `View workflow: ${record.workflow.name ?? record.task}, ${stateText}, ${doneText}${counts.failed ? `, ${failedText}` : ""}`,
        ja: `ワークフローを表示：${record.workflow.name ?? record.task}、${stateText}、${doneText}${counts.failed ? `、${failedText}` : ""}`,
      })}
      accessibilityHint={pick({ zh: "查看完整流程和各个 Agent 的过程", en: "Shows the whole run and each agent's steps", ja: "全体の流れと各サブエージェントの過程を表示" })}
      style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 12, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.inset }}
    >
      <WorkflowMark state={state} />
      <View style={{ flex: 1, gap: 3 }}>
        <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{record.workflow.name ?? record.task}</Text>
        <Text numberOfLines={1} style={[type.caption, { color: counts.failed || state === "failed" ? colors.danger : colors.secondaryLabel }]}>
          {[stateText, doneText, counts.running ? pick({ zh: `${counts.running} 个运行中`, en: `${counts.running} running`, ja: `${counts.running} 件実行中` }) : undefined].filter(Boolean).join(" · ")}
        </Text>
      </View>
      {counts.failed > 0 ? <Text style={[type.caption, { color: colors.danger }]}>{failedText}</Text> : null}
      <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.tertiaryLabel} />
    </PressableFeedback>
  );
});

export function WorkflowCardContent({ record, sessionId }: { record: WorkflowRecord; sessionId?: string }) {
  const { pick } = useLocale();
  return (
    <View style={{ backgroundColor: colors.inset, borderRadius: radius.card, borderCurve: "continuous", padding: 14, gap: 9 }}>
      <Pressable disabled={!sessionId} onPress={() => openWorkflow(sessionId!, record.toolCallId)} accessibilityRole="button" accessibilityLabel={pick({ zh: `查看工作流：${record.workflow.name ?? record.task}`, en: `View workflow: ${record.workflow.name ?? record.task}`, ja: `ワークフローを表示：${record.workflow.name ?? record.task}` })}>
        <WorkflowSummary record={record} compact />
      </Pressable>
      <WorkflowPreview workflow={record.workflow} sessionId={sessionId} />
      <Pressable disabled={!sessionId} onPress={() => openWorkflow(sessionId!, record.toolCallId)} accessibilityRole="button" style={{ minHeight: 40, flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderTopWidth: 0.5, borderTopColor: colors.separator }}>
        <Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>{pick({ zh: "查看完整流程", en: "View full run", ja: "全体を表示" })}</Text>
        <Icon sf="arrow.right" md="arrow_forward" size={14} color={colors.accent} />
      </Pressable>
    </View>
  );
}

export function LiveWorkflowsBar({ sessionId, subagentsRunning = 0 }: { sessionId: string; subagentsRunning?: number }) {
  const records = useClient((state) => state.workflows[sessionId]);
  const live = useMemo(() => Object.values(records ?? {}).filter((record) => workflowIsLive(record.workflow)), [records]);
  const taskRecords = useClient((state) => state.tasks[sessionId]);
  const taskCount = Object.values(taskRecords ?? {}).filter((task) => task.state === "running").length;
  const { pick } = useLocale();
  const tasksRunning = pick({ zh: `${taskCount} 个后台任务运行中`, en: `${taskCount} background task${taskCount === 1 ? "" : "s"} running`, ja: `バックグラウンドタスク ${taskCount} 件実行中` });
  const subagentsText = pick({ zh: `${subagentsRunning} 个子智能体运行中`, en: `${subagentsRunning} subagent${subagentsRunning === 1 ? "" : "s"} running`, ja: `サブエージェント ${subagentsRunning} 件実行中` });
  if (taskCount) return <PressableFeedback accessibilityRole="button" accessibilityLabel={tasksRunning} onPress={() => router.push({ pathname: "/session/[id]/agents", params: { id: sessionId } })} outerStyle={{ marginHorizontal: 12, marginBottom: 2 }} style={{ padding: 12, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.inset, flexDirection: "row", alignItems: "center", gap: 10 }}>
    <Icon sf="terminal" md="terminal" size={18} color={colors.running} />
    <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: colors.label, fontWeight: "600" }]}>{tasksRunning}{live.length
      ? ` · ${pick({ zh: `${live.length} 个工作流`, en: `${live.length} workflow${live.length === 1 ? "" : "s"}`, ja: `ワークフロー ${live.length} 件` })}`
      : subagentsRunning ? ` · ${pick({ zh: `${subagentsRunning} 个子智能体`, en: `${subagentsRunning} subagent${subagentsRunning === 1 ? "" : "s"}`, ja: `サブエージェント ${subagentsRunning} 件` })}` : ""}</Text>
    <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.tertiaryLabel} />
  </PressableFeedback>;
  if (!live.length) {
    if (!subagentsRunning) return null;
    return <PressableFeedback accessibilityRole="button" accessibilityLabel={subagentsText} onPress={() => router.push({ pathname: "/session/[id]/agents", params: { id: sessionId } })} outerStyle={{ marginHorizontal: 12, marginBottom: 2 }} style={{ padding: 12, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.inset, flexDirection: "row", alignItems: "center", gap: 10 }}>
      <Icon sf="square.stack.3d.up" md="layers" size={18} color={colors.running} />
      <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: colors.label, fontWeight: "600" }]}>{subagentsText}</Text>
      <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.tertiaryLabel} />
    </PressableFeedback>;
  }
  const first = live[0]!;
  const counts = workflowCounts(first.workflow);
  const phase = workflowCurrentPhase(first.workflow);
  const activeCounts = live.reduce((sum, record) => {
    const next = workflowCounts(record.workflow);
    return { running: sum.running + next.running, paused: sum.paused + next.paused };
  }, { running: 0, paused: 0 });
  const activity = [
    activeCounts.running ? pick({ zh: `${activeCounts.running} 个 Agent 运行中`, en: `${agentsEn(activeCounts.running)} running`, ja: `サブエージェント ${activeCounts.running} 件実行中` }) : undefined,
    activeCounts.paused ? pick({ zh: `${activeCounts.paused} 个已暂停`, en: `${activeCounts.paused} paused`, ja: `${activeCounts.paused} 件一時停止` }) : undefined,
  ].filter(Boolean).join(" · ") || pick({ zh: "等待 Agent 启动", en: "Waiting for agents", ja: "サブエージェントの起動待ち" });
  return (
    <PressableFeedback
      accessibilityRole="button"
      accessibilityLabel={live.length > 1
        ? pick({ zh: `查看 ${live.length} 个进行中的工作流`, en: `View ${live.length} running workflows`, ja: `実行中のワークフロー ${live.length} 件を表示` })
        : pick({ zh: `查看工作流：${first.workflow.name ?? first.task}`, en: `View workflow: ${first.workflow.name ?? first.task}`, ja: `ワークフローを表示：${first.workflow.name ?? first.task}` })}
      onPress={() => live.length === 1 ? openWorkflow(sessionId, first.toolCallId) : router.push({ pathname: "/session/[id]/workflows", params: { id: sessionId } })}
      outerStyle={{ marginHorizontal: 12, marginBottom: 2 }}
      style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.inset, flexDirection: "row", alignItems: "center", gap: 10 }}
    >
      <WorkflowMark state={first.workflow.state} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text numberOfLines={1} style={[type.footnote, { color: colors.label, fontWeight: "600" }]}>
          {live.length > 1 ? pick({ zh: `${live.length} 个工作流进行中`, en: `${live.length} workflows running`, ja: `ワークフロー ${live.length} 件実行中` }) : first.workflow.name ?? first.task}
        </Text>
        <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel }]}>
          {live.length > 1 ? activity
            : first.workflow.state === "stopped" ? pick({ zh: `已停止 · ${counts.running + counts.paused} 个 Agent 尚未结束`, en: `Stopped · ${agentsEn(counts.running + counts.paused)} still running`, ja: `停止 · 未終了のサブエージェント ${counts.running + counts.paused} 件` })
            : [phase, first.workflow.state === "paused" ? pick({ zh: "已暂停", en: "Paused", ja: "一時停止中" }) : activity, pick({ zh: `${counts.completed} 个已完成`, en: `${counts.completed} done`, ja: `${counts.completed} 件完了` })].filter(Boolean).join(" · ")}
        </Text>
      </View>
      <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.tertiaryLabel} />
    </PressableFeedback>
  );
}
