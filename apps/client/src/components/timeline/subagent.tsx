import { subagentDisplay, subagentStatus, type TimelineItem } from "@linkshell/client-core";
import { router } from "expo-router";
import { memo } from "react";
import { ActivityIndicator, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { useClient } from "@/lib/client";
import { describeTool } from "@/lib/describe";
import { compactNumber, duration } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import { useNow } from "@/lib/use-now";
import { findWorkflowAgent } from "@/lib/workflows";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Icon } from "../icon";
import { StatusDot } from "../status";
import { SubagentGlyph } from "../subagent-glyph";
import { PressableFeedback } from "../pressable-feedback";
import { useTimelineSession } from "./context";

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

export function plainTail(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[#*_`>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** What the sub-agent is doing right now, from the newest item of its own timeline. */
export function currentActivity(children: TimelineItem[]): string | undefined {
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!;
    if (child.kind === "tool") {
      const described = describeTool(child);
      return `${described.verb}${described.subject}${described.suffix ?? ""}`;
    }
    if (child.kind === "thought" && child.streaming) return localText({ zh: "思考中…", en: "Thinking…", ja: "思考中…" });
    if (child.kind === "agent") return child.streaming ? localText({ zh: "正在写回复…", en: "Writing reply…", ja: "返信を作成中…" }) : plainTail(child.text);
  }
  return undefined;
}

/** The sub-agent's final report: its last message. */
export function finalReport(children: TimelineItem[]): Extract<TimelineItem, { kind: "agent" }> | undefined {
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!;
    if (child.kind === "agent" && child.text.trim()) return child;
  }
  return undefined;
}

/** Running state, step count and elapsed time of a sub-agent call. */
export function useSubagentProgress(item: ToolItem) {
  const sessionId = useTimelineSession();
  const { pick, locale } = useLocale();
  // The computer's own record of it, once listed: it knows a background
  // sub-agent is still at work after its call returned, and one that was killed.
  const record = useClient((state) => (sessionId ? state.subagents[sessionId]?.find((entry) => entry.toolCallId === item.id) : undefined));
  const worker = useClient((state) => sessionId ? findWorkflowAgent(state.workflows[sessionId], item.id) : undefined);
  const children = item.sub?.items ?? [];
  const detail = item.detail?.type === "subagent" ? item.detail : undefined;
  const workflow = detail?.workflow;
  // The rule the desktop uses too.
  const status = subagentStatus(item, record, worker?.state);
  const outcome = status.phase;
  const running = status.live;
  const failed = outcome === "failed";
  const now = useNow(running ? 1000 : null);
  const steps = worker?.toolCalls ?? children.filter((child) => child.kind === "tool").length;
  // Background sub-agents' calls return at launch; the work ends with their last event.
  const lastChild = children.reduce((latest, child) => Math.max(latest, child.kind === "tool" ? (child.endedTs ?? child.ts) : child.ts), 0);
  const elapsed = worker?.durationMs ?? (running ? now : (worker?.endedAt ?? record?.endedAt ?? Math.max(item.endedTs ?? item.ts, lastChild))) - (worker?.startedAt ?? record?.startedAt ?? item.ts);
  const paused = outcome === "paused";
  const stopped = outcome === "stopped";
  const unknown = outcome === "unknown";
  const workflowSummary = workflow ? [
    workflow.started !== undefined
      ? pick({ zh: `已完成 ${workflow.completed ?? 0} / 已启动 ${workflow.started} 个 Agent`, en: `${workflow.completed ?? 0} of ${workflow.started} Agents done`, ja: `${workflow.started} 個中 ${workflow.completed ?? 0} 個のサブエージェントが完了` })
      : pick({ zh: "正在启动…", en: "Starting…", ja: "起動中…" }),
    workflow.tokens !== undefined ? `${compactNumber(workflow.tokens)}${pick({ zh: " Token", en: " tokens", ja: " トークン" })}` : null,
    paused ? pick({ zh: "已暂停", en: "Paused", ja: "一時停止中" }) : stopped ? pick({ zh: "已停止", en: "Stopped", ja: "停止済み" }) : null,
  ].filter(Boolean).join(" · ") : undefined;
  const display = subagentDisplay({ name: detail?.name ?? record?.name, agentType: detail?.agentType ?? record?.agentType }, locale);
  return {
    children,
    running,
    failed,
    steps,
    elapsed,
    paused,
    stopped,
    unknown,
    workflow: !!workflow,
    name: display.title,
    role: display.role,
    model: worker?.model ?? detail?.model,
    task: detail?.task ?? item.title.replace(/^[^:：]*[:：]\s*/, ""),
    summary:
      [
        workflowSummary ?? (steps ? pick({ zh: `${steps} 步`, en: steps === 1 ? "1 step" : `${steps} steps`, ja: `${steps} ステップ` }) : null),
        elapsed >= 1000
          ? running
            ? pick({ zh: `已运行 ${duration(workflow?.durationMs ?? elapsed)}`, en: `Running ${duration(workflow?.durationMs ?? elapsed)}`, ja: `実行 ${duration(workflow?.durationMs ?? elapsed)}` })
            : pick({ zh: `用时 ${duration(workflow?.durationMs ?? elapsed)}`, en: `Took ${duration(workflow?.durationMs ?? elapsed)}`, ja: `所要 ${duration(workflow?.durationMs ?? elapsed)}` })
          : null,
        paused && !workflow
          ? pick({ zh: "已暂停", en: "Paused", ja: "一時停止中" })
          : stopped
            ? pick({ zh: "已停止", en: "Stopped", ja: "停止済み" })
            : unknown
              ? pick({ zh: "结果待确认", en: "Unconfirmed", ja: "結果未確認" })
              : failed
                ? pick({ zh: "失败", en: "Failed", ja: "失敗" })
                : null,
      ]
        .filter(Boolean)
        .join(" · ") || (running ? pick({ zh: "正在启动…", en: "Starting…", ja: "起動中…" }) : pick({ zh: "已完成", en: "Done", ja: "完了" })),
  };
}

/**
 * A sub-agent in the timeline: its task, a live line while it works and its
 * report when done. Its whole run opens in a sheet. Works for any agent whose
 * host driver nests the sub-agent's updates under the spawning call.
 */
export const SubagentCard = memo(function SubagentCard({ item }: { item: ToolItem }) {
  const sessionId = useTimelineSession();
  const { pick } = useLocale();
  const progress = useSubagentProgress(item);
  const { children, running, failed } = progress;
  const activity = currentActivity(children);
  const report = running ? undefined : finalReport(children);

  return (
    <PressableFeedback
      disabled={!sessionId}
      onPress={() => {
        haptics.selection();
        router.push({ pathname: "/session/[id]/agent/[call]", params: { id: sessionId!, call: item.id } });
      }}
      accessibilityRole="button"
      accessibilityLabel={pick({ zh: `${progress.name}：${progress.task}`, en: `${progress.name}: ${progress.task}`, ja: `${progress.name}：${progress.task}` })}
      accessibilityHint={progress.workflow
        ? pick({ zh: "查看工作流和各个 Agent 的过程", en: "Shows the workflow and each Agent's steps", ja: "ワークフローと各 Agent の過程を表示します" })
        : pick({ zh: "查看这个子智能体的全部过程", en: "Shows all of this subagent's steps", ja: "このサブエージェントの全過程を表示します" })}
      style={{ backgroundColor: colors.inset, borderRadius: radius.card, borderCurve: "continuous", padding: 12, gap: 8 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <SubagentGlyph sessionId={sessionId} toolCallId={item.id} size={30} />
        <View style={{ flex: 1, gap: 1 }}>
          <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
            {progress.name}
          </Text>
          {progress.model || progress.role ? (
            <Text numberOfLines={1} style={[type.caption, { color: colors.tertiaryLabel }]}>
              {[progress.role, progress.model].filter(Boolean).join(" · ")}
            </Text>
          ) : null}
        </View>
        <StatusMark running={running && !progress.paused} failed={failed} paused={progress.paused} stopped={progress.stopped} unknown={progress.unknown} />
        <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.quaternaryLabel} weight="semibold" />
      </View>

      {progress.task ? (
        <Text numberOfLines={2} style={[type.subhead, { color: colors.secondaryLabel }]}>
          {progress.task}
        </Text>
      ) : null}

      {running && activity ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <StatusDot />
          <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: colors.accent }]}>
            {activity}
          </Text>
        </View>
      ) : null}

      {report ? (
        <Text numberOfLines={3} style={[type.footnote, { color: colors.label }]}>
          {plainTail(report.text)}
        </Text>
      ) : null}

      <Text style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{progress.summary}</Text>
    </PressableFeedback>
  );
});

export function StatusMark({ running, failed, paused, stopped, unknown }: { running: boolean; failed: boolean; paused?: boolean; stopped?: boolean; unknown?: boolean }) {
  // Paused is not waiting on the user: amber is kept for what needs them.
  if (paused) return <Icon sf="pause.circle" md="pause_circle" size={16} color={colors.secondaryLabel} />;
  if (stopped) return <Icon sf="stop.circle" md="stop_circle" size={16} color={colors.secondaryLabel} />;
  if (unknown) return <Icon sf="questionmark.circle" md="help_outline" size={16} color={colors.secondaryLabel} />;
  if (running) return <ActivityIndicator size="small" color={colors.accent} />;
  if (failed) return <Icon sf="xmark.circle.fill" md="cancel" size={16} color={colors.danger} />;
  // Done is the normal end, not a success to celebrate: grey, as the visual system has it.
  return <Icon sf="checkmark.circle" md="check_circle" size={16} color={colors.tertiaryLabel} />;
}
