import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { usePageInsets } from "@/components/adaptive-page";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useActionsFor, useClientFor } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { sessionTitle } from "@/lib/describe";
import { SheetHeader } from "@/components/sheet-header";
import { colors } from "@/theme/colors";
import { type, radius } from "@/theme/type";

/** Names a session (in the agent too, where it keeps names: Codex, Claude). */
export function RenameScreen() {
  const insets = usePageInsets();
  const { pick, t } = useLocale();
  const { id, computerKey } = useLocalSearchParams<{ id: string; computerKey?: string }>();
  const summary = useClientFor(computerKey, (state) => state.sessions[id]);
  const actions = useActionsFor(computerKey);
  const [title, setTitle] = useState(() => (summary ? sessionTitle(summary) : ""));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await actions.rename(id, title.trim());
      haptics.success();
      router.back();
    } catch (reason) {
      haptics.error();
      setError(reason instanceof Error ? reason.message : String(reason));
      setSaving(false);
    }
  };

  return (
    <KeyboardAwareScrollView contentInsetAdjustmentBehavior="never" style={{ flex: 1, backgroundColor: colors.sheet }} contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: insets.bottom + 24, gap: 14 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" bottomOffset={20}>
      <SheetHeader title={t("session.rename")} actions={[{ key: "save", label: t("common.save"), icon: { sf: "checkmark", md: "check" }, onPress: () => void save(), disabled: saving, prominent: true }]} />
      <View style={{ backgroundColor: colors.sheetCard, borderRadius: radius.card, borderCurve: "continuous", paddingHorizontal: 16 }}>
        <TextInput
          value={title}
          onChangeText={setTitle}
          autoFocus
          selectTextOnFocus
          placeholder={pick({ zh: "会话名称", en: "Session name", ja: "セッション名" })}
          placeholderTextColor={colors.placeholder as string}
          returnKeyType="done"
          onSubmitEditing={() => void save()}
          maxLength={120}
          style={[type.body, { fontSize: 17, minHeight: 52, color: colors.label, paddingVertical: 13 }]}
        />
      </View>
      <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>
        {pick({ zh: "留空则恢复 Agent 自己起的名字。Codex 和 Claude 会同步这个名字。", en: "Leave it empty to use the agent's own name. Codex and Claude sync this name.", ja: "空欄にすると Agent が付けた名前に戻ります。Codex と Claude はこの名前を同期します。" })}
      </Text>
      {saving ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "正在保存…", en: "Saving…", ja: "保存中…" })}</Text> : null}
      {error ? <Text style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>{error}</Text> : null}
    </KeyboardAwareScrollView>
  );
}
