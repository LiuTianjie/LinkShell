import { useState } from "react";
import { Alert, Pressable, Switch, View } from "react-native";
import { ModelManager } from "./model-manager";
import { useLocale } from "@/lib/locale";
import { dictationKey, readDictation, saveDictation } from "@/lib/voice-preferences";
import type { DictationPreferences } from "@/lib/voice-lexicon";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Text, TextInput } from "./fixed-text";
import { Icon } from "./icon";

export function DictationSettings() {
  const { pick, t } = useLocale();
  const [key] = useState(dictationKey);
  const [prefs, setPrefs] = useState(() => readDictation(key));
  const [vocabulary, setVocabulary] = useState(prefs.vocabulary);
  const update = (patch: Partial<DictationPreferences>) => {
    const next = { ...prefs, ...patch };
    try {
      saveDictation(key, next);
      setPrefs(next);
      return true;
    } catch {
      Alert.alert(pick({ zh: "无法保存听写设置", en: "Couldn't save dictation settings", ja: "音声入力の設定を保存できません" }));
      return false;
    }
  };
  const saveWords = () => {
    const lines = vocabulary.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
    if (lines.length > 20 || lines.some((line) => {
      const parts = line.split("=>");
      return parts.length > 2 || parts.some((s) => !s.trim() || s.trim().length > 48);
    })) {
      Alert.alert(pick({ zh: "最多 20 个热词，每个词限 48 个字符。请检查替换词是否完整。", en: "Use up to 20 terms of 48 characters each. Check both sides of each replacement.", ja: "20 語まで、各 48 文字以内で入力し、置換前後の語を確認してください。" }));
      return;
    }
    update({ vocabulary });
  };
  const label = [type.subhead, { color: colors.label, fontWeight: "600" as const }];
  const note = [type.footnote, { color: colors.secondaryLabel }];
  const learning = pick({ zh: "记住纠正过的词", en: "Learn corrected words", ja: "修正した単語を学習" });
  const clear = pick({ zh: "清空记忆", en: "Clear learned words", ja: "学習した単語を消去" });
  const microphone = [
    { mode: "auto", title: pick({ zh: "自动", en: "Auto", ja: "自動" }) },
    { mode: "voice", title: pick({ zh: "人声增强", en: "Enhance voice", ja: "音声強調" }) },
    { mode: "compat", title: pick({ zh: "兼容", en: "Basic", ja: "互換" }) },
  ] as const;
  const words = pick({ zh: "自定义热词", en: "Custom vocabulary", ja: "ユーザー辞書" });
  return (
    <View style={{ gap: 14 }}>
      <ModelManager prefs={prefs} onSave={update} />
      <View style={{ gap: 12, padding: 16, backgroundColor: colors.card, borderRadius: radius.card }}>
        <Text style={label}>{pick({ zh: "麦克风处理", en: "Microphone processing", ja: "マイク処理" })}</Text>
        <View accessibilityRole="radiogroup" style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {microphone.map(({ mode, title }) => {
            const checked = mode === (prefs.processing ?? "auto");
            return (
              <Pressable key={mode} accessibilityRole="radio" accessibilityState={{ checked }}
                onPress={() => update({ processing: mode })}
                style={{ flexGrow: 1, minHeight: 44, paddingHorizontal: 10, justifyContent: "center",
                  backgroundColor: checked ? colors.accentSoft : colors.fill, borderRadius: radius.control }}>
                <Text style={[type.subhead, { textAlign: "center", color: checked ? colors.accent : colors.label }]}>{title}</Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={note}>{pick({
          zh: "自动模式会根据设备和播放情况调整。外放有回声时可试试人声增强。若出现吞字或音量不稳，请切换到兼容模式。",
          en: "Auto adapts to your device and playback. Try Enhance voice for speaker echo or Basic if words drop out or volume fluctuates.",
          ja: "自動では端末や再生状況に合わせます。スピーカーの反響には音声強調、音切れや音量のばらつきには互換をお試しください。",
        })}</Text>
      </View>
      <View style={{ gap: 12, padding: 16, backgroundColor: colors.card, borderRadius: radius.card }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={label}>{words}</Text>
          <Pressable onPress={saveWords} disabled={prefs.vocabulary === vocabulary} accessibilityRole="button" hitSlop={6}>
            <Text style={[type.subhead, { paddingVertical: 6, color: prefs.vocabulary === vocabulary ? colors.tertiaryLabel : colors.accent }]}>
              {pick({ zh: "保存", en: "Save", ja: "保存" })}
            </Text>
          </Pressable>
        </View>
        <TextInput value={vocabulary} onChangeText={setVocabulary} accessibilityLabel={words}
          autoCorrect={false} autoCapitalize="none" multiline maxLength={320} textAlignVertical="top"
          placeholder={"LinkShell\nReact Native"} placeholderTextColor={colors.tertiaryLabel}
          style={[type.callout, { backgroundColor: colors.fill, padding: 12, paddingTop: 12, borderRadius: radius.control, color: colors.label, minHeight: 86, maxHeight: 176 }]} />
        <Text style={note}>{pick({
          zh: "每行一个词。写「林克秀 => LinkShell」可在会话中自动替换。终端只使用热词提示。",
          en: "One term per line. Use “link shell => LinkShell” to replace text in chats. Terminal dictation only uses hints.",
          ja: "1 行に 1 語。「リンクシェル => LinkShell」でチャット内の表記を置換します。ターミナルではヒントのみ使います。",
        })}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Text style={[...label, { flex: 1 }]}>{learning}</Text>
          <Switch accessibilityLabel={learning} value={prefs.learn} onValueChange={(learn) => { update({ learn }); }} trackColor={{ true: colors.accentFill }} />
        </View>
        <Text style={note}>{pick({
          zh: "修改听写草稿并发送或插入后，本机最多记住 20 个短词，用于下次识别。关闭后暂停学习和使用。",
          en: "After you edit and send or insert a draft, up to 20 short terms stay on this device. Turn off to pause learning and use.",
          ja: "修正して送信または挿入した語を端末内に最大 20 語記憶します。オフにすると学習と使用を停止します。",
        })}</Text>
        {prefs.learned.length > 0 ? (
          <>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {prefs.learned.map((word) => (
                <Pressable key={word} accessibilityRole="button" accessibilityLabel={pick({ zh: "忘记 ", en: "Forget ", ja: "削除 " }) + word}
                  onPress={() => update({ learned: prefs.learned.filter((item) => item !== word) })}
                  style={{ backgroundColor: colors.fill, flexDirection: "row", gap: 6, paddingHorizontal: 10, alignItems: "center", minHeight: 36, borderRadius: radius.chip }}>
                  <Text style={note}>{word}</Text>
                  <Icon sf="xmark" md="close" size={12} color={colors.secondaryLabel} />
                </Pressable>
              ))}
            </View>
            <Pressable accessibilityRole="button" onPress={() => Alert.alert(clear, undefined, [
              { text: t("common.cancel"), style: "cancel" },
              { text: clear, style: "destructive", onPress: () => update({ learned: [] }) },
            ])}><Text style={[type.subhead, { paddingVertical: 8, color: colors.danger }]}>{clear}</Text></Pressable>
          </>
        ) : null}
      </View>
    </View>
  );
}
