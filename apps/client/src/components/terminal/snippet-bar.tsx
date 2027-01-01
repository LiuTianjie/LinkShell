import type { TerminalKeyModifiers } from "../../../modules/link-terminal/src";
import { useState } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { Text, TextInput } from "@/components/fixed-text";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import {
  addTerminalSnippet,
  removeTerminalSnippet,
  resetTerminalSnippets,
  useTerminalSnippets,
  type TerminalSnippet,
} from "@/lib/terminal-snippets";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { TerminalPress } from "./terminal-press";
import { Button } from "../button";
import { Icon } from "../icon";

const controlKeys = new Map([["\x0c", "l"], ["\x04", "d"], ["\x1a", "z"]]);

interface SnippetBarProps {
  onPaste: (text: string) => void;
  onKey: (name: string, modifiers?: TerminalKeyModifiers) => void;
  onCaptureOutput?: () => void;
}

export function SnippetBar({ onKey, onPaste, onCaptureOutput }: SnippetBarProps) {
  const snippets = useTerminalSnippets();
  const { pick, t } = useLocale();
  const [adding, setAdding] = useState(false);
  const [draftLabel, setDraftLabel] = useState("");
  const [draftCommand, setDraftCommand] = useState("");

  const runSnippet = (snippet: TerminalSnippet) => {
    haptics.selection();
    // The built-in control keys must never pass through paste sanitization.
    const ctrl = controlKeys.get(snippet.command);
    if (ctrl) onKey(ctrl, { ctrl: true });
    else onPaste(snippet.command);
  };

  const openSnippetOptions = (snippet: TerminalSnippet) => {
    haptics.medium();
    Alert.alert(snippet.label, snippet.command.length === 1 ? undefined : snippet.command, [
      {
        text: pick({ zh: "删除此快捷指令", en: "Delete snippet", ja: "スニペットを削除" }),
        style: "destructive",
        onPress: () => removeTerminalSnippet(snippet.id),
      },
      { text: t("common.cancel"), style: "cancel" },
    ]);
  };

  const promptAddSnippet = () => {
    haptics.selection();
    setDraftLabel("");
    setDraftCommand("");
    setAdding(true);
  };

  const confirmAddSnippet = () => {
    const command = draftCommand.trim();
    if (!command) return;
    haptics.success();
    addTerminalSnippet({
      label: draftLabel.trim() || command.slice(0, 18),
      command,
    });
    setAdding(false);
  };

  return (
    <View style={{ flexDirection: "row", gap: 6, height: 85 }}>
      <View style={{ gap: 5 }}>
        <Pressable
          onPress={promptAddSnippet}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "添加快捷指令", en: "Add snippet", ja: "スニペットを追加" })}
          style={({ pressed }) => [styles.action, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Icon sf="plus" md="add" size={17} color={colors.accent} />
        </Pressable>
        <Pressable
          onPress={onCaptureOutput}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "抓取终端输出发给 AI", en: "Send output to AI", ja: "出力を AI に送る" })}
          style={({ pressed }) => [styles.action, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>{pick({ zh: "发给 AI", en: "To AI", ja: "AI へ" })}</Text>
        </Pressable>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="always"
        contentContainerStyle={{ flexDirection: "row", flexWrap: "wrap", rowGap: 5, justifyContent: "space-between" }}
        style={{ flex: 1 }}
      >
        {snippets.map((snippet) => (
          <TerminalPress
            key={snippet.id}
            onPress={() => runSnippet(snippet)}
            onLongPress={() => openSnippetOptions(snippet)}
            accessibilityRole="button"
            accessibilityLabel={snippet.label}
            accessibilityHint={pick({ zh: "长按管理指令", en: "Hold to manage", ja: "長押しで管理" })}
            style={({ pressed }) => [styles.action, { width: "49%", backgroundColor: colors.fill, opacity: pressed ? 0.6 : 1 }]}
          >
            <Text numberOfLines={1} style={{ fontFamily: mono, fontSize: 12, color: colors.label }}>{snippet.label}</Text>
          </TerminalPress>
        ))}
      </ScrollView>
      <Modal
        visible={adding}
        transparent
        statusBarTranslucent
        navigationBarTranslucent
        supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
        animationType="fade"
        onRequestClose={() => setAdding(false)}
      >
        <KeyboardAvoidingView
          behavior="padding"
          style={{
            flex: 1,
            backgroundColor: colors.scrim,
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setAdding(false)} />
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxWidth: 360,
              backgroundColor: colors.cardRaised,
              borderRadius: radius.panel,
              borderCurve: "continuous",
              padding: 18,
              gap: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <Text style={[type.headline, { flexShrink: 1, color: colors.label }]}>{pick({ zh: "添加快捷指令", en: "Add Snippet", ja: "スニペットを追加" })}</Text>
              <Pressable
                onPress={() => {
                  Alert.alert(pick({ zh: "恢复默认指令？", en: "Restore default snippets?", ja: "既定のスニペットに戻しますか？" }), pick({ zh: "自定义的快捷指令将被重置为默认列表。", en: "Your custom snippets will be replaced by the default list.", ja: "カスタムのスニペットは既定の一覧にリセットされます。" }), [
                    { text: t("common.cancel"), style: "cancel" },
                    {
                      text: pick({ zh: "重置", en: "Reset", ja: "リセット" }),
                      style: "destructive",
                      onPress: () => {
                        resetTerminalSnippets();
                        setAdding(false);
                      },
                    },
                  ]);
                }}
                hitSlop={8}
              >
                <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "恢复默认", en: "Defaults", ja: "既定に戻す" })}</Text>
              </Pressable>
            </View>
            <TextInput
              value={draftLabel}
              onChangeText={setDraftLabel}
              placeholder={pick({ zh: "按钮名称（可选，如：日志）", en: "Button name (optional, e.g. Logs)", ja: "ボタン名（任意、例：ログ）" })}
              placeholderTextColor={colors.placeholder as string}
              style={[
                type.subhead,
                {
                  color: colors.label,
                  backgroundColor: colors.fill,
                  borderRadius: radius.control,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                },
              ]}
            />
            <TextInput
              value={draftCommand}
              onChangeText={setDraftCommand}
              placeholder={pick({ zh: "终端命令（如：git log --oneline -n 10）", en: "Command (e.g. git log --oneline -n 10)", ja: "コマンド（例：git log --oneline -n 10）" })}
              placeholderTextColor={colors.placeholder as string}
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                fontFamily: mono,
                fontSize: 13,
                color: colors.label,
                backgroundColor: colors.fill,
                borderRadius: radius.control,
                paddingHorizontal: 12,
                paddingVertical: 10,
              }}
            />
            <Text style={[type.caption, { color: colors.tertiaryLabel }]}>
              {pick({ zh: "轻点插入命令，按回车执行。长按可删除。", en: "Tap to insert, then press Enter to run. Hold to delete.", ja: "タップで挿入、Enter で実行。長押しで削除。" })}
            </Text>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <Button title={t("common.cancel")} variant="tonal" size="small" onPress={() => setAdding(false)} />
              <Button title={t("common.save")} variant="primary" size="small" disabled={!draftCommand.trim()} onPress={confirmAddSnippet} />
            </View>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  action: { height: 40, borderRadius: radius.control, paddingHorizontal: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.accentSoft },
});
