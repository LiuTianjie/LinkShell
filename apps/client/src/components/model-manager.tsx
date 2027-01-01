import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, Switch, View } from "react-native";
import { cancelModelDownload, checkModels, downloadModels, removeModels, useDictationModels } from "@/lib/dictation-models";
import {
  detector, downloadBytes, filesToRemove, installedBytes, installedLanguages, languages, localePack,
  missingFiles, modelSize, normalizeChoice, packs, recommendedModels, savedChoice, shared, speech,
  type ModelChoice, type ModelLanguage, type Removal,
} from "@/lib/dictation-packs";
import { detectDeviceSystemLocale, useLocale } from "@/lib/locale";
import type { DictationPreferences, VoiceLanguage } from "@/lib/voice-lexicon";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Button } from "./button";
import { Text } from "./fixed-text";
import { Icon } from "./icon";

interface Props {
  prefs: DictationPreferences;
  onSave: (value: Partial<DictationPreferences>) => boolean;
}

export function ModelManager({ prefs, onSave }: Props) {
  const { pick, t, speechLocale } = useLocale();
  const { setup } = useLocalSearchParams<{ setup?: string }>();
  const { ready, checked, checking, transfer, error } = useDictationModels();
  useEffect(() => { void checkModels(true); }, []);
  const [recommended] = useState(() => recommendedModels(detectDeviceSystemLocale() ?? speechLocale));
  const [draft, setDraft] = useState<ModelChoice>();
  const installed = installedLanguages(ready);
  const saved = savedChoice(prefs, speechLocale, ready);
  const firstUse = !prefs.selected?.length && !installed.length && prefs.language === "app";
  const choice = draft ?? (firstUse ? recommended : saved);
  const { selected, language } = choice;
  const auto = language === "auto";
  const missing = missingFiles(choice, ready);
  const size = modelSize(downloadBytes(missing));
  const changed = language !== saved.language || selected.join() !== saved.selected.join();
  const busy = checking || !!transfer;
  const labels = {
    zh: pick({ zh: "中文（简繁）", en: "Chinese", ja: "中国語" }),
    en: pick({ zh: "英语", en: "English", ja: "英語" }),
    ja: pick({ zh: "日语", en: "Japanese", ja: "日本語" }),
  };
  const manualLabels = {
    app: pick({ zh: "跟随应用", en: "App language", ja: "アプリに合わせる" }),
    zh: "简体中文", "zh-Hant": "繁體中文", en: "English", ja: "日本語",
  };
  const modes: Exclude<VoiceLanguage, "auto">[] = [];
  if (selected.length > 1 && selected.includes(localePack(speechLocale))) modes.push("app");
  if (selected.includes("zh")) modes.push("zh", "zh-Hant");
  if (selected.includes("en")) modes.push("en");
  if (selected.includes("ja")) modes.push("ja");
  const toggle = (lang: ModelLanguage) => {
    const add = !selected.includes(lang);
    const next = add ? [...selected, lang] : selected.filter((item) => item !== lang);
    setDraft(normalizeChoice(next, add && next.length === 2 ? "auto" : language, speechLocale));
  };
  const apply = () => {
    if (!selected.length || busy || !onSave(choice)) return;
    setDraft(undefined);
    if (missing.length) void downloadModels(choice);
  };
  const remove = pick({ zh: "删除", en: "Remove", ja: "削除" });
  const removeAll = pick({ zh: "删除所有模型", en: "Remove all models", ja: "すべてのモデルを削除" });
  const retry = pick({ zh: "重试", en: "Retry", ja: "再試行" });
  const confirmRemove = (lang: Removal) => {
    const files = filesToRemove(lang, ready);
    const freed = modelSize(installedBytes(ready.filter((name) => files.includes(name))));
    const title = lang === "all" ? removeAll : remove + " · " + labels[lang];
    Alert.alert(title, pick({
      zh: `将释放 ${freed}。本机所有账号共用这些模型，热词和纠错记忆会保留。`,
      en: `Free ${freed} on this device for all accounts. Your vocabulary and corrections are kept.`,
      ja: `全アカウント共通のモデルを削除し、${freed} を解放します。辞書と学習内容は残ります。`,
    }), [
      { text: t("common.cancel"), style: "cancel" },
      { text: remove, style: "destructive", onPress: async () => {
        if (!await removeModels(lang)) return;
        const remaining = saved.selected.filter((item) => item !== lang);
        if (lang === "all" || !remaining.length) onSave({ selected: undefined, language: "app" });
        else onSave(normalizeChoice(remaining, saved.language, speechLocale));
        setDraft(undefined);
      } },
    ]);
  };
  const note = [type.footnote, { color: colors.secondaryLabel }];
  const percent = transfer?.total ? Math.floor(transfer.bytes / transfer.total * 100) : 0;
  const sharedSize = modelSize(downloadBytes(shared.filter((file) => missing.includes(file))));
  const autoTitle = pick({ zh: "自动识别语言", en: "Detect language", ja: "言語を自動判定" });
  const transferLang = languages.find((lang) => speech[lang] === transfer?.file);
  const currentFile = transferLang ? labels[transferLang] : transfer?.file === detector ? autoTitle
    : pick({ zh: "共享组件", en: "Shared files", ja: "共通ファイル" });

  return (
    <View style={{ backgroundColor: colors.card, borderRadius: radius.card, padding: 16, gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={[type.headline, { color: colors.label, flex: 1 }]}>{firstUse
          ? pick({ zh: "选择离线语音模型", en: "Choose offline models", ja: "音声モデルを選択" })
          : pick({ zh: "模型管理", en: "Manage models", ja: "モデル管理" })}</Text>
        {checking ? <ActivityIndicator size="small" color={colors.accent} /> : checked && ready.length ? (
          <Text style={note}>{modelSize(installedBytes(ready))}</Text>
        ) : null}
      </View>
      <Text style={note}>{pick({
        zh: "可多选。下载后由 TinyASR 在本机转写，录音不会上传。取消勾选会停用该语言，保留已下载的文件。",
        en: "Select one or more languages. TinyASR works offline and keeps audio on your device. Unchecking a language keeps its files.",
        ja: "複数選択できます。音声は端末内で処理され、送信されません。選択を解除してもファイルは残ります。",
      })}</Text>
      {checked && languages.map((lang) => {
        const selectedRow = selected.includes(lang);
        const present = installed.includes(lang);
        const file = packs[speech[lang]];
        return (
          <View key={lang} style={{ flexDirection: "row", alignItems: "center", borderTopWidth: 0.5, borderTopColor: colors.separator }}>
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selectedRow, disabled: busy }} disabled={busy}
              onPress={() => toggle(lang)} style={({ pressed }) => ({
                flex: 1, flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 12, minHeight: 55, opacity: pressed ? 0.6 : 1,
              })}>
              <Icon sf={selectedRow ? "checkmark.circle.fill" : "circle"} md={selectedRow ? "check_circle" : "radio_button_unchecked"}
                size={23} color={selectedRow ? colors.accent : colors.tertiaryLabel} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[type.callout, { color: colors.label, fontWeight: "600" }]}>{labels[lang]}</Text>
                <Text style={note}>{present
                  ? pick({ zh: "已下载", en: "Installed", ja: "導入済み" }) + " · " + modelSize(file.installedBytes)
                  : modelSize(file.bytes)}</Text>
              </View>
            </Pressable>
            {present ? <Button title={remove} accessibilityLabel={remove + " · " + labels[lang]} variant="plain" size="small"
              disabled={busy} onPress={() => confirmRemove(lang)} /> : null}
          </View>
        );
      })}
      {checked && selected.length > 1 ? (
        <View style={{ borderTopWidth: 0.5, borderTopColor: colors.separator, paddingTop: 12, gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Text style={[type.subhead, { flex: 1, fontWeight: "600", color: colors.label }]}>{autoTitle}</Text>
            <Switch value={auto} disabled={busy} accessibilityLabel={autoTitle} trackColor={{ true: colors.accentFill }}
              onValueChange={(value) => setDraft(normalizeChoice(selected, value ? "auto" : "app", speechLocale))} />
          </View>
          <Text style={note}>{ready.includes(detector) ? "" : modelSize(packs[detector].bytes) + " · "}{pick({
            zh: "根据开头的人声，从勾选的语言中选一种用于本次听写。",
            en: "Use the first spoken words to choose one selected language for this recording.",
            ja: "冒頭の音声から、選択した言語の中で今回使用する言語を決めます。",
          })}</Text>
        </View>
      ) : null}
      {checked && !auto && modes.length > 1 ? (
        <View style={{ gap: 8 }}>
          <Text style={note}>{pick({ zh: "听写语言", en: "Dictation language", ja: "音声入力の言語" })}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {modes.map((mode) => (
              <Pressable key={mode} disabled={busy} onPress={() => setDraft({ selected, language: mode })}
                accessibilityRole="radio" accessibilityState={{ selected: language === mode }}
                style={{ backgroundColor: language === mode ? colors.accentSoft : colors.fill, paddingHorizontal: 12, minHeight: 40,
                  justifyContent: "center", borderRadius: radius.control }}>
                <Text style={[type.footnote, { color: language === mode ? colors.accent : colors.label }]}>{manualLabels[mode]}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
      {transfer ? (
        <View style={{ gap: 6 }} accessibilityLiveRegion="polite">
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View style={{ flex: 1, gap: 3 }}>
              <Text style={[type.subhead, { color: colors.accent, fontWeight: "600" }]}>
                {transfer.phase === "removing" ? pick({ zh: "正在删除", en: "Removing", ja: "削除中" })
                  : currentFile + " · " + (transfer.phase === "installing" ? pick({ zh: "校验并安装", en: "Verifying", ja: "検証中" }) : percent + "%")}
              </Text>
              {transfer.total > 0 ? <Text style={note}>{modelSize(transfer.bytes)} / {modelSize(transfer.total)}</Text> : null}
            </View>
            {transfer.phase === "downloading" ? <Button size="small" title={t("common.cancel")} onPress={cancelModelDownload} /> : <ActivityIndicator size="small" />}
          </View>
          {transfer.total > 0 ? (
            <View accessibilityRole="progressbar" accessibilityValue={{ now: percent, min: 0, max: 100 }}
              style={{ height: 5, borderRadius: 3, backgroundColor: colors.fill }}>
              <View style={{ height: 5, borderRadius: 3, backgroundColor: colors.accentFill, width: `${percent}%` }} />
            </View>
          ) : null}
        </View>
      ) : null}
      {error ? <Text accessibilityRole="alert" style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
      {!checked && !checking && error ? <Button title={retry} onPress={() => void checkModels(true)} /> : null}
      {checked && !busy ? (
        <>
          {missing.some((file) => shared.includes(file)) ? <Text style={note}>{pick({
            zh: `下载总量已包含 ${sharedSize} 共享组件。`, en: `Total includes ${sharedSize} of shared files.`, ja: `合計には共通ファイル ${sharedSize} が含まれます。`,
          })}</Text> : null}
          {missing.length || changed || !selected.length ? (
            <Button variant="primary" disabled={!selected.length} onPress={apply} title={!selected.length
              ? pick({ zh: "请至少选择一种语言", en: "Select at least one language", ja: "言語を選択してください" })
              : missing.length ? (error ? retry : pick({ zh: "下载所选模型", en: "Download selected", ja: "選択したモデルを取得" })) + " · " + size
              : pick({ zh: "应用选择", en: "Apply selection", ja: "選択を適用" })} />
          ) : setup === "1" ? (
            <Button variant="primary" title={pick({ zh: "完成，返回后点麦克风开始", en: "Done · Tap the mic to start", ja: "戻ってマイクをタップ" })}
              onPress={() => router.back()} />
          ) : <Text style={[type.footnote, { color: colors.ok }]}>{pick({ zh: "所选语言已可离线使用", en: "Ready for offline dictation", ja: "オフラインで使用できます" })}</Text>}
        </>
      ) : null}
      {ready.length > 0 ? <Button title={removeAll} variant="plain" size="small" disabled={busy} onPress={() => confirmRemove("all")} /> : null}
    </View>
  );
}
