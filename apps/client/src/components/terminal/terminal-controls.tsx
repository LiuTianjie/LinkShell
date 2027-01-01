import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState, type ComponentProps } from "react";
import { Alert, Pressable, View } from "react-native";
import { Button } from "@/components/button";
import { TextInput } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { VoiceInputBar } from "@/components/voice-input-bar";
import { describeActionError, useLocale } from "@/lib/locale";
import { sanitizeTerminalPasteText } from "@/lib/terminal-paste";
import { useVoiceInput } from "@/lib/voice-input";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { KeyBar } from "./key-bar";

interface Props extends Omit<ComponentProps<typeof KeyBar>, "hasDraft" | "onVoice" | "onDraft" | "onInsert"> {
  terminalId: string;
  cwd?: string;
  onInsert: (text: string) => Promise<void>;
  onResume: () => void;
  onSendVoice: (text: string) => Promise<void>;
}

/** Keep IME edits and voice levels local. A draft never streams keystrokes to the PTY. */
export function TerminalControls({ terminalId, cwd, onInsert, onResume, onSendVoice, ...keys }: Props) {
  const { pick, t, speechLocale } = useLocale();
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const inserting = useRef(false);
  const [busy, setBusy] = useState(false);
  const voice = useVoiceInput({
    currentText: draft,
    localeId: speechLocale,
    draftId: terminalId,
    terminal: true,
    context: [cwd ?? ""],
    onChangeText: setDraft,
    onSendAfterStop: (text) => {
      // A reviewed multiline paste is safer than submitting a series of commands.
      if (text.trim() && !/[\r\n]/.test(text)) void submit(text, true);
    },
    onError: (message) => Alert.alert(pick({ zh: "语音输入", en: "Voice input", ja: "音声入力" }), message),
  });
  const cancel = voice.cancel;
  useFocusEffect(useCallback(() => () => { void cancel(); }, [cancel]));

  const close = () => {
    setEditing(false);
    if (keys.keyboardOpen) onResume();
  };
  const submit = async (text: string, send: boolean, fromDraft = true) => {
    if (inserting.current) return;
    inserting.current = true;
    const remember = fromDraft ? voice.prepareEdit(text) : undefined;
    setBusy(true);
    try {
      if (send) await onSendVoice(text);
      else await onInsert(text);
      if (fromDraft) {
        remember?.();
        setDraft("");
        close();
      }
    } catch (reason) {
      Alert.alert(pick({ zh: "插入失败", en: "Could not insert", ja: "挿入できませんでした" }), describeActionError(reason));
    } finally {
      inserting.current = false;
      setBusy(false);
    }
  };
  const insert = (text: string, fromDraft: boolean) => {
    const clean = sanitizeTerminalPasteText(text);
    if (!clean || inserting.current) return;
    const paste = () => submit(text, false, fromDraft);
    if (!/[\r\n]/.test(clean)) return void paste();
    // A shell without bracketed paste may interpret embedded newlines as Enter.
    Alert.alert(
      pick({ zh: "插入多行文本？", en: "Insert multiple lines?", ja: "複数行を挿入しますか？" }),
      pick({ zh: "部分程序会将换行当作回车，可能立即执行命令。", en: "Some programs treat newlines as Enter and may run commands immediately.", ja: "改行を Enter として扱うプログラムでは、コマンドがすぐに実行される場合があります。" }),
      [{ text: t("common.cancel"), style: "cancel" }, { text: pick({ zh: "插入", en: "Insert", ja: "挿入" }), onPress: () => void paste() }],
    );
  };

  if (!editing) return (
    <KeyBar {...keys} hasDraft={!!draft} onDraft={() => setEditing(true)}
      onInsert={(text) => insert(text, false)}
      onVoice={() => { setEditing(true); void voice.start(); }} />
  );

  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: 6, gap: 4 }}>
      <TextInput
        accessibilityLabel={pick({ zh: "终端草稿", en: "Terminal draft", ja: "ターミナルの下書き" })}
        placeholder={pick({ zh: "写下提示词或命令，回车换行", en: "Prompt or command. Return adds a line.", ja: "プロンプトやコマンドを入力。Enter で改行" })}
        placeholderTextColor={colors.placeholder}
        autoFocus={!voice.recording}
        editable={!busy && !voice.recording}
        value={draft}
        selection={voice.recording ? { start: draft.length, end: draft.length } : undefined}
        onChangeText={(next) => { voice.editDraft(next); setDraft(next); }}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        multiline
        submitBehavior="newline"
        style={[type.callout, { color: colors.label, height: keys.compact ? 40 : 68, textAlignVertical: "top", padding: 4 }]}
      />
      {voice.recording ? (
        <VoiceInputBar
          elapsedSeconds={voice.elapsedSeconds}
          levels={voice.levels}
          canceling={voice.canceling}
          processing={voice.processing}
          finishing={voice.finishing}
          hasText={!!voice.partialText.trim()}
          onCancel={() => void voice.cancel()}
          onFinish={() => void voice.stop(false)}
          onSendNow={/[\r\n]/.test(draft) ? undefined : () => void voice.stop(true)}
        />
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable accessibilityRole="button" disabled={busy} onPress={close}
            accessibilityLabel={pick({ zh: "收起并保留草稿", en: "Keep draft", ja: "下書きを保持して閉じる" })}
            style={({ pressed }) => ({ padding: 12, opacity: pressed ? 0.6 : 1 })}>
            <Icon sf="chevron.down" md="expand_more" size={18} />
          </Pressable>
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void voice.start()}
            accessibilityLabel={pick({ zh: "语音输入", en: "Dictate", ja: "音声入力" })}
            style={({ pressed }) => ({ padding: 12, opacity: pressed ? 0.6 : 1 })}>
            <Icon sf="mic" md="mic" size={18} />
          </Pressable>
          <View style={{ flex: 1 }} />
          {!!draft && <Button title={pick({ zh: "清除", en: "Clear", ja: "クリア" })} variant="plain" size="small" disabled={busy}
            onPress={() => { voice.editDraft(""); setDraft(""); }} />}
          <Button title={pick({ zh: "插入终端", en: "Insert", ja: "挿入" })} variant="primary" size="small"
            busy={busy} disabled={!draft} onPress={() => insert(draft, true)} />
        </View>
      )}
    </View>
  );
}
