import { formatConfigOptionDescription } from "@linkshell/client-core";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { usePageInsets } from "@/components/adaptive-page";
import { Button } from "@/components/button";
import { Alert, Platform, ScrollView, StyleSheet, Switch, useColorScheme, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { SheetHeader } from "@/components/sheet-header";
import { ConfigMenu } from "@/components/config-menu";
import { useActions, useClient, useSessionSubscription } from "@/lib/client";
import { optionLabel } from "@/lib/labels";
import { useLocale } from "@/lib/locale";
import { sheetBottom } from "@/lib/sheet-bottom";
import { colors } from "@/theme/colors";
import { type, radius } from "@/theme/type";

export function SessionSettingsScreen() {
  useColorScheme();
  const { id, option: selected } = useLocalSearchParams<{ id: string; option?: string }>();
  const insets = usePageInsets();
  const { pick, locale } = useLocale();
  useSessionSubscription(id);
  const config = useClient((state) => state.views[id]?.config);
  const summary = useClient((state) => state.sessions[id]);
  const tier = useClient((state) => state.machine?.agents.find((agent) => agent.id === summary?.agent)?.tier);
  const acp = useClient((state) => state.machine?.agents.find((agent) => agent.id === summary?.agent)?.capabilities.acp);
  const usage = useClient((state) => state.views[id]?.usage);
  const driver = useClient((state) => state.views[id]?.driver) ?? summary?.driver;
  // A Codex session another Codex process holds syncs settings to its next turn.
  const heldElsewhere = tier === "multi_client" && driver === "desktop";
  const online = useClient((state) => state.status === "online");
  const actions = useActions();
  const [modelsError, setModelsError] = useState<string>();
  const [modelsRevision, setModelsRevision] = useState(0);
  useEffect(() => {
    if (!online || !summary?.agent) return;
    let alive = true;
    void actions.agentModels(summary.agent, summary.cwd).then(
      () => { if (alive) setModelsError(undefined); },
      (error: unknown) => { if (alive) setModelsError(error instanceof Error ? error.message : String(error)); },
    );
    return () => { alive = false; };
  }, [actions, online, summary?.agent, summary?.cwd, id, modelsRevision]);
  const options = [...(config ?? [])].sort((a, b) => Number(b.id === selected) - Number(a.id === selected));
  return <ScrollView
    style={{ flexGrow: 0, backgroundColor: colors.sheet }}
    contentInsetAdjustmentBehavior="never"
    contentContainerStyle={{
      paddingTop: Platform.OS === "android" ? 24 : 16,
      paddingBottom: sheetBottom(insets.bottom, { floating: true }),
      paddingLeft: Math.max(16, insets.left + 16),
      paddingRight: Math.max(16, insets.right + 16),
    }}
    keyboardShouldPersistTaps="handled"
  >
    <View collapsable={false} style={{ width: "100%", maxWidth: 680, alignSelf: "center", gap: 12 }}>
    <SheetHeader title={pick({ zh: "会话设置", en: "Session Settings", ja: "セッション設定" })} />
    {modelsError ? <View style={{ gap: 8 }}><Text style={[type.footnote, { color: colors.danger }]}>{pick({ zh: `模型更新失败：${modelsError}`, en: `Couldn't update models: ${modelsError}`, ja: `モデルを更新できませんでした：${modelsError}` })}</Text><Button title={pick({ zh: "重试读取模型", en: "Retry", ja: "再試行" })} onPress={() => setModelsRevision((value) => value + 1)} /></View> : null}
    {heldElsewhere ? <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "会话同时开在电脑的另一个 Codex 里，修改将同步到下一轮对话。", en: "This session is also open in another Codex on the computer. Changes apply from its next turn.", ja: "このセッションはコンピュータの別の Codex でも開いています。変更は次のターンから反映されます。" })}</Text> : null}
    {/* One grouped list, as Settings draws one: a label and its value per row. */}
    {options.length ? <View style={{ borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.sheetCard, overflow: "hidden" }}>
      {options.map((option, index) => <View key={option.id} style={{ minHeight: 52, paddingLeft: 16, paddingRight: option.type === "boolean" ? 16 : 10, paddingVertical: 4, flexDirection: "row", alignItems: "center", gap: 12, borderTopWidth: index ? StyleSheet.hairlineWidth : 0, borderTopColor: colors.separator }}>
        <View style={{ flex: 1, gap: 2, paddingVertical: 8 }}><Text style={[type.body, { color: colors.label }]}>{optionLabel(option, locale)}</Text>{formatConfigOptionDescription(option, locale) ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{formatConfigOptionDescription(option, locale)}</Text> : null}</View>
        {option.type === "boolean" ? <Switch accessibilityLabel={optionLabel(option, locale)} disabled={!online} value={option.current === "on"} onValueChange={(value) => void actions.setConfig(id, option.id, value ? "on" : "off").catch((error: unknown) => Alert.alert(pick({ zh: "切换失败", en: "Couldn't switch", ja: "切り替えに失敗しました" }), error instanceof Error ? error.message : String(error)))} /> : <ConfigMenu option={option} disabled={!online} onChange={(value) => void actions.setConfig(id, option.id, value).catch((error: unknown) => Alert.alert(pick({ zh: "切换失败", en: "Couldn't switch", ja: "切り替えに失敗しました" }), error instanceof Error ? error.message : String(error)))} />}
      </View>)}
    </View> : <Text style={[type.body, { color: colors.secondaryLabel }]}>{pick({ zh: "Agent 尚未报告会话设置，接管会话后会自动更新。", en: "The agent hasn't reported its settings yet. They update once you take over the session.", ja: "Agent はまだ設定を報告していません。セッションを引き継ぐと自動で更新されます。" })}</Text>}
    <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "改动从下一条消息开始生效。", en: "Changes take effect from the next message.", ja: "変更は次のメッセージから反映されます。" })}</Text>
    {usage?.tokens ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({
      zh: `输入 ${usage.tokens.inputTokens.toLocaleString()} · 输出 ${usage.tokens.outputTokens.toLocaleString()} · 总计 ${usage.tokens.totalTokens.toLocaleString()} Token`,
      en: `Input ${usage.tokens.inputTokens.toLocaleString()} · Output ${usage.tokens.outputTokens.toLocaleString()} · Total ${usage.tokens.totalTokens.toLocaleString()} tokens`,
      ja: `入力 ${usage.tokens.inputTokens.toLocaleString()} · 出力 ${usage.tokens.outputTokens.toLocaleString()} · 合計 ${usage.tokens.totalTokens.toLocaleString()} トークン`,
    })}</Text> : null}
    {usage?.cost ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "累计费用", en: "Total cost", ja: "累計コスト" })} {usage.cost.currency} {usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 6 })}</Text> : null}
    {acp && summary ? <Button title={pick({ zh: "会话工具与附加目录", en: "Session Tools & Extra Folders", ja: "セッションのツールと追加フォルダ" })} onPress={() => router.push({ pathname: "/acp", params: { agent: summary.agent, sessionId: id } })} /> : null}
    </View>
  </ScrollView>;
}
