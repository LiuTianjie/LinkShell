import { useState } from "react";
import { router } from "expo-router";
import { Platform, View } from "react-native";
import type { BackgroundTask } from "@linkshell/wire";
import { Text } from "./fixed-text";
import { PressableFeedback } from "./pressable-feedback";
import { Icon } from "./icon";
import { StatusDot } from "./status";
import { Button } from "./button";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { duration } from "@/lib/format";
import { useNow } from "@/lib/use-now";
import { useLocale } from "@/lib/locale";
import { localText, type LocalizedTriplet } from "@/lib/locale-text";

const TASK_STATUS_TEXT: Record<BackgroundTask["state"], LocalizedTriplet> = {
  running: { zh: "运行中", en: "Running", ja: "実行中" },
  completed: { zh: "已完成", en: "Completed", ja: "完了" },
  failed: { zh: "失败", en: "Failed", ja: "失敗" },
  stopped: { zh: "已停止", en: "Stopped", ja: "停止済み" },
  unknown: { zh: "状态待确认", en: "Unconfirmed", ja: "状態未確認" },
};

// Getters, so each read is in the app's current language.
export const taskStatus = {} as Record<BackgroundTask["state"], string>;
for (const key of Object.keys(TASK_STATUS_TEXT) as BackgroundTask["state"][]) {
  Object.defineProperty(taskStatus, key, { enumerable: true, get: () => localText(TASK_STATUS_TEXT[key]) });
}
/** Finished tasks shown before the rest fold behind a button, when nothing runs. */
const SHOWN_ENDED = 5;

export function TaskList({ sessionId, tasks }: { sessionId: string; tasks: BackgroundTask[] }) {
  const [open, setOpen] = useState(false);
  const { pick } = useLocale();
  const now = useNow(tasks.some((task) => task.state === "running") ? 1000 : 30_000);
  const live = tasks.filter((task) => task.state === "running");
  const ended = tasks.filter((task) => task.state !== "running");
  // Finished tasks fold away behind running ones when there are several; without running ones the
  // newest few stay in view (a long session leaves thousands of finished commands).
  const keep = live.length > 0 ? 0 : SHOWN_ENDED;
  const foldable = ended.length > Math.max(keep, 1);
  const expanded = !foldable || open;
  const hidden = ended.length - keep;
  return <View style={{ gap: 10, marginBottom: 18 }}>
    <Text style={[type.headline, { color: colors.label, paddingHorizontal: 4, paddingTop: Platform.OS === "android" ? 16 : 0 }]}>{pick({ zh: "后台任务", en: "Background Tasks", ja: "バックグラウンドタスク" })}</Text>
    {[...live, ...(expanded ? ended : ended.slice(0, keep))].map((task) => <PressableFeedback key={task.id} accessibilityRole="button" accessibilityLabel={pick({ zh: `${task.title}，${pick(TASK_STATUS_TEXT[task.state])}`, en: `${task.title}, ${pick(TASK_STATUS_TEXT[task.state])}`, ja: `${task.title}、${pick(TASK_STATUS_TEXT[task.state])}` })} onPress={() => router.push({ pathname: "/session/[id]/task/[task]", params: { id: sessionId, task: task.id } })} style={{ padding: 14, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.sheetCard, flexDirection: "row", gap: 12, alignItems: "center" }}>
      <Icon sf="terminal" md="terminal" size={22} color={colors.secondaryLabel} />
      <View style={{ flex: 1, gap: 5 }}>
        <Text numberOfLines={2} style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{task.title}</Text>
        <View style={{ flexDirection: "row", gap: 5, alignItems: "center" }}>{task.state === "running" ? <StatusDot /> : null}<Text style={[type.footnote, { flexShrink: 1, color: task.state === "failed" ? colors.danger : colors.secondaryLabel }]}>{task.kind === "monitor" ? "Monitor" : "Shell"} · {pick(TASK_STATUS_TEXT[task.state])} · {duration(Math.max(0, (task.endedAt ?? now) - task.startedAt))}</Text></View>
        {task.summary ? <Text numberOfLines={2} style={[type.caption, { color: colors.secondaryLabel }]}>{task.summary}</Text> : null}
      </View>
      <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.tertiaryLabel} />
    </PressableFeedback>)}
    {foldable ? <Button title={open
      ? pick({ zh: `收起其他 ${hidden} 个任务`, en: `Hide ${hidden} other tasks`, ja: `他の ${hidden} 件を閉じる` })
      : pick({ zh: `查看其他 ${hidden} 个任务`, en: `Show ${hidden} other tasks`, ja: `他の ${hidden} 件を表示` })} variant="plain" onPress={() => setOpen(!open)} /> : null}
  </View>;
}
