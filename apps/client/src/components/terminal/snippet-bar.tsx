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
import { Button } from "../button";
import { Icon } from "../icon";

export interface SnippetBarProps {
  onSendInput: (data: string) => void;
  onPaste: (text: string) => void;
  onKey: (name: string, modifiers?: TerminalKeyModifiers) => void;
  onCaptureOutput?: () => void;
}

export function SnippetBar({ onSendInput, onPaste, onCaptureOutput }: SnippetBarProps) {
  const snippets = useTerminalSnippets();
  const { pick, t } = useLocale();
  const [adding, setAdding] = useState(false);
  const [draftLabel, setDraftLabel] = useState("");
  const [draftCommand, setDraftCommand] = useState("");

  const runSnippet = (snippet: TerminalSnippet) => {
    haptics.selection();
    if (snippet.autoEnter !== false) {
      onSendInput(`${snippet.command}\r`);
    } else {
      onPaste(snippet.command);
    }
  };

  const openSnippetOptions = (snippet: TerminalSnippet) => {
    haptics.medium();
    Alert.alert(snippet.label, snippet.command, [
      {
        text: pick({ zh: "仅粘贴到命令行（不回车）", en: "Paste only (no Return)", ja: "貼り付けのみ（Enter なし）" }),
        onPress: () => onPaste(snippet.command),
      },
      {
        text: pick({ zh: "立即执行", en: "Run now", ja: "今すぐ実行" }),
        onPress: () => onSendInput(`${snippet.command}\r`),
      },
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
      autoEnter: true,
    });
    setAdding(false);
  };

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingTop: 6,
        paddingBottom: 5,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.separator,
      }}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="always"
        contentContainerStyle={{ gap: 6, paddingHorizontal: 8, alignItems: "center" }}
        style={{ flex: 1 }}
      >
        {onCaptureOutput ? (
          <Pressable
            onPress={() => {
              haptics.selection();
              onCaptureOutput();
            }}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "抓取终端输出发给 AI", en: "Send terminal output to AI", ja: "ターミナル出力を AI に送る" })}
            style={({ pressed }) => ({
              height: 28,
              paddingHorizontal: 10,
              borderRadius: 14,
              borderCurve: "continuous",
              backgroundColor: colors.accentSoft,
              opacity: pressed ? 0.6 : 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
            })}
          >
            <Icon sf="sparkles" md="auto_awesome" size={11} color={colors.accent} />
            <Text style={[type.caption, { color: colors.accent, fontWeight: "600" }]}>{pick({ zh: "发给 AI", en: "To AI", ja: "AI へ" })}</Text>
          </Pressable>
        ) : null}

        {snippets.map((snippet) => (
          <Pressable
            key={snippet.id}
            onPress={() => runSnippet(snippet)}
            onLongPress={() => openSnippetOptions(snippet)}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: `快捷指令 ${snippet.label}`, en: `Snippet ${snippet.label}`, ja: `スニペット ${snippet.label}` })}
            accessibilityHint={pick({ zh: "点击发送，长按管理或仅粘贴", en: "Tap to send. Long press to manage or paste only", ja: "タップで送信、長押しで管理・貼り付けのみ" })}
            style={({ pressed }) => ({
              height: 28,
              paddingHorizontal: 10,
              borderRadius: 14,
              borderCurve: "continuous",
              backgroundColor: colors.fill,
              opacity: pressed ? 0.6 : 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
            })}
          >
            <Text style={{ fontFamily: mono, fontSize: 12, fontWeight: "500", color: colors.label }}>
              {snippet.label}
            </Text>
          </Pressable>
        ))}

        <Pressable
          onPress={promptAddSnippet}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "添加快捷指令", en: "Add snippet", ja: "スニペットを追加" })}
          style={({ pressed }) => ({
            width: 28,
            height: 28,
            borderRadius: 14,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
            opacity: pressed ? 0.6 : 1,
            alignItems: "center",
            justifyContent: "center",
          })}
        >
          <Icon sf="plus" md="add" size={12} color={colors.secondaryLabel} weight="bold" />
        </Pressable>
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
              {pick({ zh: "点击按钮直接执行；长按任意按钮可选择仅粘贴或删除。", en: "Tap a button to run it; long press any button to paste only or delete it.", ja: "タップで実行、長押しで貼り付けのみ・削除を選べます。" })}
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
