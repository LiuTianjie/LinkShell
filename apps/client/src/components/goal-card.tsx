import { goalBar, goalDoneKey } from "@linkshell/client-core";
import type { SessionGoal } from "@linkshell/wire";
import { router } from "expo-router";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "./fixed-text";
import { Glass } from "./glass";
import { Icon } from "./icon";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { compactNumber } from "@/lib/format";
import { useLocale } from "@/lib/locale";
import { localText, type LocalizedTriplet } from "@/lib/locale-text";

const GOAL_STATUS_TEXT: Record<SessionGoal["status"], LocalizedTriplet> = {
  active: { zh: "进行中", en: "In progress", ja: "進行中" },
  paused: { zh: "已暂停", en: "Paused", ja: "一時停止中" },
  blocked: { zh: "需要处理", en: "Needs you", ja: "対応が必要" },
  usageLimited: { zh: "用量受限", en: "Usage limited", ja: "利用上限" },
  budgetLimited: { zh: "预算已用完", en: "Budget used up", ja: "予算超過" },
  complete: { zh: "已完成", en: "Complete", ja: "完了" },
};

// Getters, so each read is in the app's current language.
export const goalStatus = {} as Record<SessionGoal["status"], string>;
for (const key of Object.keys(GOAL_STATUS_TEXT) as SessionGoal["status"][]) {
  Object.defineProperty(goalStatus, key, { enumerable: true, get: () => localText(GOAL_STATUS_TEXT[key]) });
}

export function GoalCard({ sessionId, goal }: { sessionId: string; goal: SessionGoal }) {
  const { pick } = useLocale();
  const status = pick(GOAL_STATUS_TEXT[goal.status]);
  return <Pressable accessibilityRole="button" accessibilityLabel={pick({ zh: `目标：${goal.objective}，${status}`, en: `Goal: ${goal.objective}, ${status}`, ja: `ゴール：${goal.objective}、${status}` })} onPress={() => router.push({ pathname: "/session/[id]/goal", params: { id: sessionId } })} style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}>
    {/* One of the cards above the composer: its frame, so they stack as one column. */}
    <Glass style={{ borderRadius: radius.panel, paddingVertical: 12, paddingHorizontal: 14, gap: 6 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon sf="target" md="flag" size={15} color={colors.secondaryLabel} />
      <Text style={[type.footnote, { flex: 1, color: colors.secondaryLabel, fontWeight: "600" }]}>{pick({ zh: `目标 · ${status}`, en: `Goal · ${status}`, ja: `ゴール · ${status}` })}</Text>
      <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.quaternaryLabel} weight="semibold" />
    </View>
    <Text numberOfLines={2} style={[type.subhead, { color: colors.label }]}>{goal.objective}</Text>
    {goal.tokensUsed !== undefined ? <Text style={[type.caption, { color: colors.secondaryLabel }]}>{compactNumber(goal.tokensUsed)}{goal.tokenBudget ? ` / ${compactNumber(goal.tokenBudget)}` : ""}{pick({ zh: " Token", en: " tokens", ja: " トークン" })}{goal.timeUsedSeconds !== undefined ? pick({ zh: ` · ${Math.floor(goal.timeUsedSeconds / 60)} 分钟`, en: ` · ${Math.floor(goal.timeUsedSeconds / 60)} min`, ja: ` · ${Math.floor(goal.timeUsedSeconds / 60)} 分` }) : ""}</Text> : null}
    {goal.iterations !== undefined ? <Text style={[type.caption, { color: colors.secondaryLabel }]}>{pick({ zh: `已检查 ${goal.iterations} 轮`, en: `Checked ${goal.iterations} ${goal.iterations === 1 ? "time" : "times"}`, ja: `${goal.iterations} 回チェック済み` })}</Text> : null}
    </Glass>
  </Pressable>;
}

/** Completion notes closed in this run of the app: the card stays closed when the session is opened again. */
const dismissedDone = new Set<string>();

/**
 * The goal above the composer: its card while it is worked on. A met goal is no longer in the
 * way: one light line says it is done, and closing it takes it away.
 */
export function ComposerGoal({ sessionId, goal }: { sessionId: string; goal: SessionGoal | null | undefined }) {
  const { pick } = useLocale();
  const key = goal ? goalDoneKey(sessionId, goal) : "";
  const [, setClosed] = useState(0);
  const shown = goalBar(goal, dismissedDone.has(key));
  if (!goal || !shown) return null;
  if (shown === "goal") return <GoalCard sessionId={sessionId} goal={goal} />;
  const close = () => {
    dismissedDone.add(key);
    setClosed((count) => count + 1);
  };
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 14, minHeight: 36 }}>
    <Icon sf="checkmark.circle" md="check_circle" size={14} color={colors.secondaryLabel} />
    <Pressable accessibilityRole="button" accessibilityLabel={pick({ zh: `目标已完成：${goal.objective}`, en: `Goal complete: ${goal.objective}`, ja: `ゴール達成：${goal.objective}` })} onPress={() => router.push({ pathname: "/session/[id]/goal", params: { id: sessionId } })} style={({ pressed }) => ({ flex: 1, opacity: pressed ? 0.6 : 1 })}>
      <Text numberOfLines={1} style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: `目标已完成 · ${goal.objective}`, en: `Goal complete · ${goal.objective}`, ja: `ゴール達成 · ${goal.objective}` })}</Text>
    </Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel={pick({ zh: "关闭完成提示", en: "Dismiss", ja: "閉じる" })} hitSlop={8} onPress={close} style={({ pressed }) => ({ width: 36, height: 36, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}>
      <Icon sf="xmark" md="close" size={12} color={colors.tertiaryLabel} weight="semibold" />
    </Pressable>
  </View>;
}
