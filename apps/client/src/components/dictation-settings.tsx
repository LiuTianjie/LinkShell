import { router, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Alert, Pressable, Switch, View } from "react-native";
import { useLocale } from "@/lib/locale";
import { dictationKey, readDictation, saveDictation } from "@/lib/voice-preferences";
import type { DictationPreferences } from "@/lib/voice-lexicon";
import { checkModels, useDictationModels } from "@/lib/dictation-models";
import { installedLanguages, installedBytes, modelSize } from "@/lib/dictation-packs";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Text, TextInput } from "./fixed-text";
import { ModelManager } from "./model-manager";
import { SettingsDivider, SettingsMenu, SettingsRow, SettingsSection } from "./settings-list";

// The settings home's content width (account-screen.tsx): its pages keep the same column on an iPad.
const FORM = { width: "100%", maxWidth: 560, alignSelf: "center" } as const;

const terms = (source: string) => source.split(/[\n,，]/).map((word) => word.trim()).filter(Boolean);

export function DictationSettings() {
  const { pick, t } = useLocale();
  const { setup, section } = useLocalSearchParams<{ setup?: string; section?: string }>();
  const models = section === "models" || setup === "1";
  const [key] = useState(dictationKey);
  const [prefs, setPrefs] = useState(() => readDictation(key));
  const [vocabulary, setVocabulary] = useState(prefs.vocabulary);
  const { checked, ready, transfer } = useDictationModels();
  useFocusEffect(useCallback(() => {
    setPrefs(readDictation(key));
    if (!models) void checkModels();
  }, [key, models]));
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
  const modelTitle = pick({ zh: "语言与模型", en: "Languages and models", ja: "言語とモデル" });
  const words = pick({ zh: "自定义热词", en: "Custom vocabulary", ja: "ユーザー辞書" });
  const memory = pick({ zh: "已记住的词", en: "Learned words", ja: "学習した単語" });
  if (models) return (
    <>
      <Stack.Screen options={{ title: modelTitle, headerRight: () => null }} />
      <View style={FORM}><ModelManager prefs={prefs} onSave={update} /></View>
    </>
  );
  if (section === "vocabulary") {
    const lines = terms(vocabulary);
    const dirty = prefs.vocabulary !== vocabulary;
    const save = () => {
      if (lines.length > 20 || lines.some((line) => {
        const parts = line.split("=>");
        return parts.length > 2 || parts.some((s) => !s.trim() || s.trim().length > 48);
      })) {
        Alert.alert(pick({ zh: "最多 20 个热词，每个词限 48 个字符。请检查替换词是否完整。", en: "Use up to 20 terms of 48 characters each. Check both sides of each replacement.", ja: "20 語まで、各 48 文字以内で入力し、置換前後の語を確認してください。" }));
      } else if (update({ vocabulary })) router.back();
    };
    return (
      <>
        <Stack.Screen options={{ title: words, headerRight: () => (
          <Pressable accessibilityRole="button" onPress={save} disabled={!dirty} hitSlop={8} style={{ minHeight: 44, justifyContent: "center" }}>
            <Text style={[type.callout, { color: dirty ? colors.accent : colors.tertiaryLabel }]}>{pick({ zh: "保存", en: "Save", ja: "保存" })}</Text>
          </Pressable>
        ) }} />
        <View style={FORM}>
        <TextInput value={vocabulary} onChangeText={setVocabulary} accessibilityLabel={words}
          autoCorrect={false} autoCapitalize="none" multiline maxLength={320} textAlignVertical="top"
          placeholder={pick({ zh: "LinkShell\nReact Native\n林克秀 => LinkShell", en: "LinkShell\nReact Native\nlink shell => LinkShell", ja: "LinkShell\nReact Native\nリンクシェル => LinkShell" })} placeholderTextColor={colors.tertiaryLabel}
          style={[type.chat, { paddingHorizontal: 0, paddingVertical: 8, color: colors.label, minHeight: 156, maxHeight: 340 }]} />
        <SettingsDivider />
        <View style={{ flexDirection: "row", gap: 16, paddingVertical: 12 }}>
          <Text style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>{pick({
            zh: "每行一个词。用 => 指定会话中的自动替换，终端只使用热词提示。",
            en: "One term per line. Use => to replace text in chats. Terminal dictation only uses hints.",
            ja: "1 行に 1 語。=> でチャット内の表記を置換します。ターミナルではヒントのみ使います。",
          })}</Text>
          <Text style={[type.footnote, { color: lines.length > 20 ? colors.danger : colors.secondaryLabel }]}>{lines.length} / 20</Text>
        </View>
        </View>
      </>
    );
  }
  if (section === "memory") {
    const clear = pick({ zh: "清空记忆", en: "Clear learned words", ja: "学習した単語を消去" });
    return (
      <>
        <Stack.Screen options={{ title: memory, headerRight: () => null }} />
        <View style={FORM}>
        {prefs.learned.map((word) => (
          <View key={word}>
            <SettingsRow title={word} accessory={
              <Pressable accessibilityRole="button" hitSlop={8} onPress={() => update({ learned: prefs.learned.filter((item) => item !== word) })}>
                <Text style={[type.subhead, { color: colors.danger, paddingVertical: 6 }]}>{pick({ zh: "忘记", en: "Forget", ja: "削除" })}</Text>
              </Pressable>
            } />
            <SettingsDivider />
          </View>
        ))}
        {prefs.learned.length ? <SettingsRow title={clear} tint={colors.danger} accessory={false}
          onPress={() => Alert.alert(clear, undefined, [
            { text: t("common.cancel"), style: "cancel" },
            { text: clear, style: "destructive", onPress: () => update({ learned: [] }) },
          ])} /> : <Text style={[type.callout, { color: colors.secondaryLabel }]}>{pick({ zh: "还没有记住的词", en: "No learned words yet", ja: "学習した単語はありません" })}</Text>}
        </View>
      </>
    );
  }
  const count = (n: number) => pick({ zh: n + " 个", en: String(n), ja: n + " 件" });
  const learning = pick({ zh: "记住纠正过的词", en: "Learn corrected words", ja: "修正した単語を学習" });
  const open = (section: string) => router.push({ pathname: "/dictation/[section]", params: { section } });
  const modelValue = transfer ? pick({ zh: "处理中", en: "In progress", ja: "処理中" })
    : !checked ? undefined : installedLanguages(ready).length ? modelSize(installedBytes(ready))
    : pick({ zh: "未下载", en: "Not downloaded", ja: "未ダウンロード" });
  return (
    <View style={[FORM, { gap: 28 }]}>
      <SettingsSection title={pick({ zh: "语音识别", en: "Speech recognition", ja: "音声認識" })}
        footer={pick({ zh: "下载模型后，录音只在本机转写。", en: "After downloading a model, audio is transcribed on this device.", ja: "ダウンロード後、音声は端末内だけで処理されます。" })}>
        <SettingsRow icon={{ sf: "waveform", md: "graphic_eq" }} title={modelTitle} value={modelValue} onPress={() => open("models")} />
        <SettingsDivider inset={34} />
        <SettingsMenu title={pick({ zh: "麦克风处理", en: "Microphone processing", ja: "マイク処理" })}
          icon={{ sf: "mic", md: "mic" }} selected={prefs.processing ?? "auto"}
          options={[
            { value: "auto", label: pick({ zh: "自动", en: "Auto", ja: "自動" }) },
            { value: "voice", label: pick({ zh: "人声增强", en: "Enhance voice", ja: "音声強調" }) },
            { value: "compat", label: pick({ zh: "兼容", en: "Basic", ja: "互換" }) },
          ] as const} onChange={(processing) => update({ processing })} />
      </SettingsSection>
      <SettingsSection title={pick({ zh: "词汇与纠错", en: "Vocabulary and corrections", ja: "辞書と修正" })}
        footer={pick({ zh: "修改听写草稿并发送或插入后，本机会记住最近纠正的 20 个词。关闭后暂停学习和使用。", en: "Up to 20 corrections stay on this device after you send or insert an edited draft. Turn off to pause learning and use.", ja: "修正して送信または挿入した語を端末内に最大 20 語記憶します。オフにすると学習と使用を停止します。" })}>
        <SettingsRow icon={{ sf: "text.book.closed", md: "menu_book" }} title={words} value={count(terms(prefs.vocabulary).length)} onPress={() => open("vocabulary")} />
        <SettingsDivider inset={34} />
        <SettingsRow icon={{ sf: "checkmark.bubble", md: "spellcheck" }} title={learning}
          accessory={<Switch accessibilityLabel={learning} value={prefs.learn} onValueChange={(learn) => { update({ learn }); }} trackColor={{ true: colors.accentFill }} />} />
        {prefs.learned.length > 0 && <>
          <SettingsDivider inset={34} />
          <SettingsRow icon={{ sf: "clock", md: "history" }} title={memory} value={count(prefs.learned.length)} onPress={() => open("memory")} />
        </>}
      </SettingsSection>
    </View>
  );
}
