import { formatConfigOptionDescription } from "@linkshell/client-core";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { usePageInsets } from "@/components/adaptive-page";
import { Button } from "@/components/button";
import { Alert, Platform, ScrollView, Switch, useColorScheme, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { SheetHeader } from "@/components/sheet-header";
import { SettingsDivider, SettingsRow, SettingsSection } from "@/components/settings-list";
import type { IconProps } from "@/components/icon";
import { ConfigMenu } from "@/components/config-menu";
import { useActions, useClient, useSessionSubscription } from "@/lib/client";
import { optionLabel } from "@/lib/labels";
import { useLocale } from "@/lib/locale";
import { sheetBottom } from "@/lib/sheet-bottom";
import { colors } from "@/theme/colors";
import { listLayout, type } from "@/theme/type";

// A mark per kind of setting; a permission mode keeps its shield beside the value.
const OPTION_ICON: Record<"model" | "model_config" | "mode" | "effort" | "other" | "boolean", Pick<IconProps, "sf" | "md">> = {
  model: { sf: "cpu", md: "memory" },
  model_config: { sf: "slider.horizontal.3", md: "tune" },
  mode: { sf: "hand.raised", md: "back_hand" },
  effort: { sf: "gauge.with.needle", md: "speed" },
  other: { sf: "slider.horizontal.3", md: "tune" },
  boolean: { sf: "switch.2", md: "toggle_on" },
};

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
  const inset = listLayout.icon + listLayout.gap;
  return <ScrollView
    style={{ flexGrow: 0, backgroundColor: colors.sheet }}
    contentInsetAdjustmentBehavior="never"
    contentContainerStyle={{
      paddingTop: Platform.OS === "android" ? 16 : 4,
      paddingBottom: sheetBottom(insets.bottom, { floating: true }),
      paddingLeft: insets.left + listLayout.inset,
      paddingRight: insets.right + listLayout.inset,
    }}
    keyboardShouldPersistTaps="handled"
  >
    <View collapsable={false} style={{ width: "100%", maxWidth: 680, alignSelf: "center", gap: listLayout.sectionGap }}>
    <SheetHeader title={pick({ zh: "会话设置", en: "Session Settings", ja: "セッション設定" })} />
    {modelsError ? <View style={{ gap: 8, alignItems: "flex-start" }}><Text style={[type.footnote, { color: colors.danger }]}>{pick({ zh: `模型更新失败：${modelsError}`, en: `Couldn't update models: ${modelsError}`, ja: `モデルを更新できませんでした：${modelsError}` })}</Text><Button title={pick({ zh: "重试读取模型", en: "Retry", ja: "再試行" })} onPress={() => setModelsRevision((value) => value + 1)} /></View> : null}
    {/* One list as Settings draws one: a mark, the name, and the current value, which opens the choices. */}
    {options.length ? <SettingsSection footer={heldElsewhere
      ? pick({ zh: "会话同时开在电脑的另一个 Codex 里，修改将同步到下一轮对话。", en: "This session is also open in another Codex on the computer. Changes apply from its next turn.", ja: "このセッションはコンピュータの別の Codex でも開いています。変更は次のターンから反映されます。" })
      : pick({ zh: "改动从下一条消息开始生效。", en: "Changes take effect from the next message.", ja: "変更は次のメッセージから反映されます。" })}>
      {options.map((option, index) => {
        const label = optionLabel(option, locale);
        const change = (value: string) => {
          void actions.setConfig(id, option.id, value).catch((error: unknown) => Alert.alert(
            pick({ zh: "切换失败", en: "Couldn't switch", ja: "切り替えに失敗しました" }),
            error instanceof Error ? error.message : String(error),
          ));
        };
        return (
          <View key={option.id}>
            {index > 0 && <SettingsDivider inset={inset} />}
            <SettingsRow icon={option.type === "boolean" ? OPTION_ICON.boolean : OPTION_ICON[option.category]} title={label} detail={formatConfigOptionDescription(option, locale) || undefined}
              accessory={option.type === "boolean"
                ? <Switch accessibilityLabel={label} disabled={!online} value={option.current === "on"} onValueChange={(value) => change(value ? "on" : "off")} trackColor={{ true: colors.accentFill }} />
                : <ConfigMenu option={option} disabled={!online} onChange={change} />} />
          </View>
        );
      })}
      {acp && summary ? <>
        <SettingsDivider inset={inset} />
        <SettingsRow icon={{ sf: "wrench.and.screwdriver", md: "build" }} title={pick({ zh: "会话工具与附加目录", en: "Session Tools & Extra Folders", ja: "セッションのツールと追加フォルダ" })} onPress={() => router.push({ pathname: "/acp", params: { agent: summary.agent, sessionId: id } })} />
      </> : null}
    </SettingsSection> : <>
      <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{pick({ zh: "Agent 尚未报告会话设置，接管会话后会自动更新。", en: "The agent hasn't reported its settings yet. They update once you take over the session.", ja: "Agent はまだ設定を報告していません。セッションを引き継ぐと自動で更新されます。" })}</Text>
      {acp && summary ? <SettingsRow icon={{ sf: "wrench.and.screwdriver", md: "build" }} title={pick({ zh: "会话工具与附加目录", en: "Session Tools & Extra Folders", ja: "セッションのツールと追加フォルダ" })} onPress={() => router.push({ pathname: "/acp", params: { agent: summary.agent, sessionId: id } })} /> : null}
    </>}
    {usage?.tokens || usage?.cost ? <SettingsSection title={pick({ zh: "用量", en: "Usage", ja: "使用量" })}>
      {usage.tokens ? <>
        <SettingsRow icon={{ sf: "arrow.up.circle", md: "arrow_circle_up" }} title={pick({ zh: "输入", en: "Input", ja: "入力" })} value={usage.tokens.inputTokens.toLocaleString()} />
        <SettingsDivider inset={inset} />
        <SettingsRow icon={{ sf: "arrow.down.circle", md: "arrow_circle_down" }} title={pick({ zh: "输出", en: "Output", ja: "出力" })} value={usage.tokens.outputTokens.toLocaleString()} />
        <SettingsDivider inset={inset} />
        <SettingsRow icon={{ sf: "sum", md: "functions" }} title={pick({ zh: "总计 Token", en: "Total tokens", ja: "合計トークン" })} value={usage.tokens.totalTokens.toLocaleString()} />
      </> : null}
      {usage.cost ? <>
        {usage.tokens ? <SettingsDivider inset={inset} /> : null}
        <SettingsRow icon={{ sf: "creditcard", md: "payments" }} title={pick({ zh: "累计费用", en: "Total cost", ja: "累計コスト" })} value={`${usage.cost.currency} ${usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 6 })}`} />
      </> : null}
    </SettingsSection> : null}
    </View>
  </ScrollView>;
}
