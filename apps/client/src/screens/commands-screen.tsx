import { router, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { usePageInsets } from "@/components/adaptive-page";
import { SheetHeader } from "@/components/sheet-header";
import { Icon } from "@/components/icon";
import { useSessionCommands } from "@/lib/use-session-commands";
import { useComposerDraft } from "@/lib/use-composer-draft";
import { useActions, useClient, useSessionSubscription } from "@/lib/client";
import { commandDetail, matchCommands, type Command } from "@/lib/commands";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { mono, type, radius } from "@/theme/type";

/**
 * The agent's slash commands, searchable: the common ones first (compact,
 * context, usage…), then skills and the rest. Picking one puts it in the
 * composer, ready for its arguments.
 */
export function CommandsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  useSessionSubscription(id);
  const insets = usePageInsets();
  const { pick: text, locale } = useLocale();
  const { commands } = useSessionCommands(id);
  const { setText } = useComposerDraft(id);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const actions = useActions();
  const online = useClient((state) => state.status === "online");
  const shown = useMemo(() => matchCommands(commands, query, locale), [commands, query, locale]);

  const pick = (command: Command) => {
    haptics.selection();
    if (command.action === "goal") { router.replace({ pathname: "/session/[id]/goal", params: { id } }); return; }
    if (command.action === "settings") { router.replace({ pathname: "/session/[id]/settings", params: { id, option: command.optionId } }); return; }
    if (command.action === "commands") { setQuery(""); return; }
    // The composer can unmount in adaptive layouts; write its persistent draft
    // instead of depending on a live event listener behind this sheet.
    // What was already typed stays, behind the command (replacing a command typed before it).
    setText((current) => `/${command.name} ${current.replace(/^\s*[／/]\S*\s*/, "")}`.trimEnd() + " ");
    router.back();
  };

  return (
    <View style={{ flex: 1 }}>
      <SheetHeader title={text({ zh: "命令", en: "Commands", ja: "コマンド" })} actions={commands.some((command) => command.name === "reload-skills") ? [{ key: "refresh", label: text({ zh: "刷新命令", en: "Refresh Commands", ja: "コマンドを更新" }), icon: { sf: "arrow.clockwise", md: "refresh" }, disabled: !online || refreshing, onPress: () => {
        setRefreshing(true);
        void actions.send(id, [{ type: "text", text: "/reload-skills" }], { now: true }).then((delivery) => {
          if (delivery === "failed") Alert.alert(text({ zh: "刷新失败", en: "Refresh failed", ja: "更新に失敗しました" }), text({ zh: "请在会话中查看原因后重试", en: "Check the session for the reason, then try again.", ja: "セッションで原因を確認してから再試行してください。" }));
        }).finally(() => setRefreshing(false));
      } }] : []} />
      <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 44,
            paddingHorizontal: 12,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
          }}
        >
          <Icon sf="magnifyingglass" md="search" size={15} color={colors.secondaryLabel} />
          <TextInput
            accessibilityLabel={text({ zh: "搜索命令", en: "Search commands", ja: "コマンドを検索" })}
            value={query}
            onChangeText={setQuery}
            placeholder={text({ zh: "搜索命令", en: "Search commands", ja: "コマンドを検索" })}
            placeholderTextColor={colors.placeholder as string}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
            style={[type.callout, { flex: 1, color: colors.label, minHeight: 44, paddingVertical: 8 }]}
          />
        </View>
      </View>
      {/* Wrapped: a sheet stretches a scroll view that's a direct child of the screen over the whole sheet. */}
      <View style={{ flex: 1, overflow: "hidden" }}>
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustKeyboardInsets
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24 }}
        >
          {shown.length === 0 ? (
            <Text style={[type.subhead, { color: colors.tertiaryLabel, textAlign: "center", marginTop: 28 }]}>
              {commands.length === 0
                ? text({ zh: "这个 Agent 还没有报告可用的命令", en: "This agent hasn't reported any commands yet", ja: "この Agent はまだコマンドを報告していません" })
                : text({ zh: `没有找到「${query.trim()}」`, en: `Nothing found for “${query.trim()}”`, ja: `「${query.trim()}」は見つかりません` })}
            </Text>
          ) : (
            <View style={{ backgroundColor: colors.sheetCard, borderRadius: radius.card, borderCurve: "continuous", overflow: "hidden" }}>
              {shown.map((command, index) => {
                const detail = commandDetail(command, locale);
                return (
                  <Pressable
                    key={command.name}
                    onPress={() => pick(command)}
                    accessibilityRole="button"
                    accessibilityLabel={`/${command.name}${detail ? `${text({ zh: "，", en: ", ", ja: "、" })}${detail}` : ""}`}
                    style={({ pressed }) => ({
                      minHeight: 46,
                      justifyContent: "center",
                      gap: 1,
                      paddingHorizontal: 14,
                      paddingVertical: 9,
                      backgroundColor: pressed ? colors.fill : undefined,
                      borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: colors.separator,
                    })}
                  >
                    <Text numberOfLines={1} style={{ fontFamily: mono, fontSize: 15, lineHeight: 20, color: colors.label, fontWeight: "600" }}>
                      /{command.name}
                      {command.hint ? <Text style={{ color: colors.tertiaryLabel, fontWeight: "400" }}> {command.hint}</Text> : null}
                    </Text>
                    {detail ? (
                      <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
                        {detail}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          )}
        </ScrollView>
      </View>
    </View>
  );
}
