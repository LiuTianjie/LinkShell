import { useEffect, useState } from "react";
import { useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import type { GoalChange } from "@linkshell/wire";
import { usePageInsets } from "@/components/adaptive-page";
import { Text, TextInput } from "@/components/fixed-text";
import { SheetHeader } from "@/components/sheet-header";
import { Button } from "@/components/button";
import { goalStatus } from "@/components/goal-card";
import { useActions, useClient, useConnection, useSessionSubscription } from "@/lib/client";
import { useLocale } from "@/lib/locale";
import { agentLook } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { listLayout, type, radius } from "@/theme/type";

export function GoalScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = usePageInsets();
  const { pick } = useLocale();
  useSessionSubscription(id);
  const session = useClient((state) => state.sessions[id]);
  const driver = useClient((state) => state.views[id]?.driver ?? state.sessions[id]?.driver);
  const goal = useClient((state) => state.views[id]?.goal);
  const offered = useClient((state) => state.views[id]?.commands.some((command) => command.name === "goal"));
  const online = useClient((state) => state.status === "online");
  const { link } = useConnection();
  const actions = useActions();
  const codex = session?.agent === "codex";
  const agentName = agentLook(session?.agent ?? "").name;
  const [objective, setObjective] = useState(goal?.objective ?? "");
  const [budget, setBudget] = useState(goal?.tokenBudget?.toString() ?? "");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!editing) { setObjective(goal?.objective ?? ""); setBudget(goal?.tokenBudget?.toString() ?? ""); }
  }, [goal?.objective, goal?.tokenBudget, editing]);
  useEffect(() => {
    if (!codex || !online) return;
    let active = true;
    void link.call("sessions.goal", { sessionId: id, change: { action: "get" } }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, [codex, online, link, id]);

  const change = async (change: GoalChange) => {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      if (codex) await link.call("sessions.goal", { sessionId: id, change });
      else {
        const text = change.action === "set" ? `/goal ${change.objective}` : change.action === "clear" ? "/goal clear" : "/goal";
        const delivery = await actions.send(id, [{ type: "text", text }], { now: true });
        if (delivery === "failed") throw new Error(pick({ zh: "目标命令未发送成功，请在会话中重试", en: "The goal command wasn't sent. Try again in the session.", ja: "ゴールコマンドを送信できませんでした。セッションで再試行してください。" }));
        setNotice(delivery === "queued"
          ? pick({ zh: `目标命令已排队，等待 ${agentName} 执行`, en: `Goal command queued for ${agentName}`, ja: `ゴールコマンドを予約しました。${agentName} の実行待ちです` })
          : pick({ zh: "已发送目标命令，执行结果会显示在会话中", en: "Goal command sent. The result shows in the session.", ja: "ゴールコマンドを送信しました。結果はセッションに表示されます" }));
      }
      setEditing(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const save = () => {
    const tokenBudget = budget.trim() ? Number(budget) : undefined;
    if (!objective.trim() || (codex && objective.trim().length > 4000)) { setError(pick({ zh: "请输入目标，Codex 目标最多 4000 字符", en: "Enter a goal. Codex goals are up to 4000 characters.", ja: "ゴールを入力してください。Codex のゴールは最大 4000 文字です" })); return; }
    if (!codex && ["clear", "stop", "off", "reset", "none", "cancel"].includes(objective.trim())) { setError(pick({ zh: `这是 ${agentName} 的清除指令，请输入具体的完成条件`, en: `That clears ${agentName}'s goal. Describe when the work is done instead.`, ja: `これは ${agentName} のクリア指示です。具体的な完了条件を入力してください` })); return; }
    if (codex && tokenBudget !== undefined && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) { setError(pick({ zh: "Token 预算必须为正整数", en: "The token budget must be a positive whole number", ja: "Token 予算は正の整数で入力してください" })); return; }
    void change({ action: "set", objective: objective.trim(), ...(codex && tokenBudget !== undefined ? { tokenBudget } : {}) });
  };
  const readOnly = codex && driver === "desktop";
  const disabled = busy || !online || !offered || readOnly;
  return <KeyboardAwareScrollView contentContainerStyle={{ paddingHorizontal: listLayout.inset, paddingTop: 12, paddingBottom: Math.max(40, insets.bottom + 24), gap: 16 }} keyboardShouldPersistTaps="handled" bottomOffset={24}>
    <SheetHeader title={pick({ zh: "持续目标", en: "Session Goal", ja: "継続ゴール" })} />
    <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{codex
      ? pick({ zh: "设定完成条件，让 Codex 持续推进；可以暂停、继续或清除目标。", en: "Set a finish condition and Codex keeps working toward it. You can pause, resume or clear the goal.", ja: "完了条件を設定すると Codex が作業を続けます。ゴールは一時停止・再開・クリアできます。" })
      : pick({ zh: `设定完成条件，让 ${agentName} 持续推进；达到条件后自动清除，也可以提前清除。`, en: `Set a finish condition and ${agentName} keeps working toward it. The goal clears itself when met, or you can clear it sooner.`, ja: `完了条件を設定すると ${agentName} が作業を続けます。条件を満たすと自動でクリアされ、先にクリアすることもできます。` })}</Text>
    {goal ? <View style={{ gap: 6 }}>
      <Text style={[type.headline, { color: goal.status === "active" ? colors.running : colors.label }]}>{goalStatus[goal.status]}</Text>
      <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{goal.tokensUsed !== undefined
        ? pick({ zh: `已用 ${goal.tokensUsed.toLocaleString()} tokens`, en: `${goal.tokensUsed.toLocaleString()} tokens used`, ja: `${goal.tokensUsed.toLocaleString()} tokens 使用` })
        : goal.iterations !== undefined
          ? pick({ zh: `已检查 ${goal.iterations} 轮`, en: `Checked ${goal.iterations} time${goal.iterations === 1 ? "" : "s"}`, ja: `${goal.iterations} 回確認済み` })
          : pick({ zh: "目标已设置", en: "Goal set", ja: "ゴール設定済み" })}</Text>
      {goal.lastReason ? <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{goal.lastReason}</Text> : null}
    </View> : <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{goal === null ? pick({ zh: "当前没有活动目标", en: "No active goal", ja: "有効なゴールはありません" }) : pick({ zh: "尚未收到目标状态", en: "No goal status yet", ja: "ゴールの状態をまだ受信していません" })}</Text>}
    <TextInput accessibilityLabel={pick({ zh: "目标内容", en: "Goal", ja: "ゴールの内容" })} value={objective} onChangeText={(value) => { setEditing(true); setObjective(value); }} multiline maxLength={codex ? 4000 : undefined} placeholder={pick({ zh: "希望完成什么？如何判断完成？", en: "What should get done? How will you know it's done?", ja: "何を達成したいですか？完了はどう判断しますか？" })} placeholderTextColor={colors.placeholder as string} style={[type.body, { minHeight: 130, padding: 14, borderRadius: radius.control, borderCurve: "continuous", backgroundColor: colors.sheetCard, color: colors.label, textAlignVertical: "top" }]} />
    {codex ? <View style={{ gap: 6 }}><Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "Token 预算（可选）", en: "Token budget (optional)", ja: "Token 予算（任意）" })}</Text><TextInput accessibilityLabel={pick({ zh: "Token 预算", en: "Token budget", ja: "Token 予算" })} value={budget} onChangeText={(value) => { setEditing(true); setBudget(value); }} keyboardType="number-pad" placeholder={goal?.tokenBudget ? pick({ zh: "留空保留现有预算", en: "Leave empty to keep the budget", ja: "空欄なら現在の予算のまま" }) : pick({ zh: "不设置预算", en: "No budget", ja: "予算なし" })} placeholderTextColor={colors.placeholder as string} style={[type.body, { padding: 14, borderRadius: radius.control, borderCurve: "continuous", backgroundColor: colors.sheetCard, color: colors.label }]} /></View> : null}
    <Button variant="primary" title={goal ? pick({ zh: "更新目标", en: "Update Goal", ja: "ゴールを更新" }) : pick({ zh: "开始目标", en: "Start Goal", ja: "ゴールを開始" })} onPress={save} disabled={disabled || !objective.trim()} />
    {codex && goal ? <Button title={goal.status === "active" ? pick({ zh: "暂停目标", en: "Pause Goal", ja: "ゴールを一時停止" }) : pick({ zh: "继续目标", en: "Resume Goal", ja: "ゴールを再開" })} onPress={() => void change({ action: goal.status === "active" ? "pause" : "resume" })} disabled={disabled || goal.status === "complete" || goal.status === "budgetLimited"} /> : null}
    {goal ? <Button variant="destructive" title={pick({ zh: "清除目标", en: "Clear Goal", ja: "ゴールをクリア" })} onPress={() => void change({ action: "clear" })} disabled={disabled} /> : null}
    {!codex ? <Button title={pick({ zh: "查询当前目标", en: "Check Current Goal", ja: "現在のゴールを確認" })} onPress={() => void change({ action: "get" })} disabled={disabled} /> : null}
    {!offered ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "当前 Agent 尚未提供 Goal 命令。请连接或接管会话，并确认电脑上的 Agent 版本支持此功能。", en: "This agent hasn't offered a Goal command. Connect to or take over the session, and check that the agent on your computer supports it.", ja: "この Agent はまだ Goal コマンドを提供していません。セッションに接続するか引き継いで、PC 上の Agent が対応しているか確認してください。" })}</Text> : null}
    {readOnly ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "会话正由电脑上的独立 Codex 客户端控制，这里可以查看目标；请在电脑端暂停或修改。", en: "A separate Codex client on the computer controls this session. You can view the goal here; pause or change it on the computer.", ja: "このセッションは PC 上の別の Codex クライアントが操作しています。ここではゴールの確認のみ可能です。一時停止や変更は PC で行ってください。" })}</Text> : null}
    {busy || notice ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel }]}>{busy ? pick({ zh: "正在处理…", en: "Working…", ja: "処理中…" }) : notice}</Text> : null}
    {error ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
  </KeyboardAwareScrollView>;
}
