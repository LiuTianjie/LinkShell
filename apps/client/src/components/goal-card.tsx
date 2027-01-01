import type { SessionGoal } from "@linkshell/wire";
import { router } from "expo-router";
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
