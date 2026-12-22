import type { EditSuggestion, EditorResult } from "@linkshell/wire";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { Text, TextInput } from "./fixed-text";
import { Button } from "./button";
import { DiffView } from "./timeline/tool-call";
import { fileChanges } from "@/lib/describe";
import { useClient, useConnection } from "@/lib/client";
import { useLocale } from "@/lib/locale";
import { AgentInteractions } from "@/screens/acp-screen";
import { AcpBanner, AcpSection } from "./acp-settings-ui";
import { AgentTile } from "./agent-tile";
import { Icon } from "./icon";
import { PressableFeedback } from "./pressable-feedback";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

export function AcpFileEditor({ path, onClose }: { path: string; onClose(): void }) {
  const { link } = useConnection();
  const agents = useClient((state) => state.machine?.agents);
  const online = useClient((state) => state.status === "online");
  const { pick } = useLocale();
  const [agent, setAgent] = useState("");
  const [editor, setEditor] = useState<EditorResult>();
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const field = useRef<TextInput>(null);
  const [suggestions, setSuggestions] = useState<EditSuggestion[]>([]);
  const [preview, setPreview] = useState<EditorResult["preview"]>();
  const [busy, setBusy] = useState(false);
  const [operation, setOperation] = useState<string>();
  const [error, setError] = useState<string>();
  const [requested, setRequested] = useState(false);
  const active = useRef<{ agent: string; id: string } | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => {
    mounted.current = false;
    const current = active.current;
    if (current) void link.call("agents.editor", { agent: current.agent, operation: "close", editorId: current.id }).catch(() => {});
  }; }, [link]);
  const run = async (action: () => Promise<void>, operation = "other") => {
    setBusy(true); setOperation(operation); setError(undefined);
    try { await action(); } catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)); } finally { if (mounted.current) { setBusy(false); setOperation(undefined); } }
  };
  const open = async (id: string) => {
    setAgent(id);
    const result = await link.call("agents.editor", { agent: id, operation: "open", path, cwd: path.slice(0, path.lastIndexOf("/")) || "/" }, 60_000);
    if (!mounted.current) { if (result.editorId) await link.call("agents.editor", { agent: id, operation: "close", editorId: result.editorId }); return; }
    active.current = { agent: id, id: result.editorId! }; setEditor(result); setText(result.text ?? ""); setSaved(result.text ?? "");
  };
  const close = () => {
    if (text !== saved) Alert.alert(
      pick({ zh: "还有未保存的更改", en: "Unsaved changes", ja: "未保存の変更があります" }),
      pick({ zh: "关闭会丢弃这个编辑页面中的修改。", en: "Closing discards the changes made here.", ja: "閉じるとこの画面での変更は破棄されます。" }),
      [
        { text: pick({ zh: "继续编辑", en: "Keep Editing", ja: "編集を続ける" }), style: "cancel" },
        { text: pick({ zh: "放弃修改", en: "Discard", ja: "破棄" }), style: "destructive", onPress: onClose },
      ],
    );
    else onClose();
  };
  const availableAgents = agents?.filter((entry) => entry.installed && entry.capabilities.acp) ?? [];
  return <ScrollView automaticallyAdjustKeyboardInsets keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingBottom: 44 }}><View style={{ width: "100%", maxWidth: 600, alignSelf: "center", gap: 20 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12 }}><View style={{ flex: 1, gap: 4 }}><Text style={[type.headline, { color: colors.label }]}>{pick({ zh: "AI 编辑建议", en: "AI Edit Suggestions", ja: "AI 編集提案" })}</Text><Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "先预览，再应用到文件", en: "Preview first, then apply to the file", ja: "プレビューしてからファイルに適用" })}</Text></View><Button title={pick({ zh: "返回阅读", en: "Back to File", ja: "閲覧に戻る" })} size="small" variant="plain" onPress={close} /></View>
    {error ? <AcpBanner message={error} /> : null}
    {!online ? <AcpBanner kind="info" message={pick({ zh: "等待电脑连接，连上后可继续编辑。", en: "Waiting for the computer. You can keep editing once it connects.", ja: "コンピュータの接続待ちです。接続後に編集を続けられます。" })} /> : null}
    {agent ? <AgentInteractions agent={agent} /> : null}
    {!editor ? <AcpSection title={pick({ zh: "选择提供编辑建议的 AI", en: "Choose an AI for suggestions", ja: "編集提案に使う AI を選択" })}>{availableAgents.length ? availableAgents.map((entry) => <PressableFeedback key={entry.id} disabled={busy || !online} accessibilityRole="button" accessibilityLabel={pick({ zh: `使用 ${entry.label} 编辑`, en: `Edit with ${entry.label}`, ja: `${entry.label} で編集` })} onPress={() => void run(() => open(entry.id))} style={{ marginHorizontal: -8, paddingHorizontal: 8, borderRadius: radius.control, borderCurve: "continuous" }}><View style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 56, opacity: busy || !online ? 0.5 : 1 }}><AgentTile agent={entry.id} size={36} /><View style={{ flex: 1, gap: 3 }}><Text style={[type.subhead, { color: colors.label, fontWeight: "500" }]}>{entry.label}</Text><Text style={[type.footnote, { color: colors.secondaryLabel }]}>{busy && agent === entry.id ? pick({ zh: "正在打开编辑页面…", en: "Opening editor…", ja: "エディタを開いています…" }) : pick({ zh: "读取文件并获取编辑建议", en: "Reads the file and suggests edits", ja: "ファイルを読み込み編集を提案" })}</Text></View><Icon sf="chevron.right" md="chevron_right" size={13} color={colors.tertiaryLabel} /></View></PressableFeedback>) : <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{pick({ zh: "电脑上还没有可用的 ACP Agent，请先在电脑页添加连接。", en: "No ACP agent is available on the computer yet. Add one on the computer page first.", ja: "コンピュータに利用できる ACP Agent がありません。先にコンピュータの画面で追加してください。" })}</Text>}</AcpSection> : <>
      <View style={{ backgroundColor: colors.code, borderRadius: radius.card, borderCurve: "continuous", overflow: "hidden" }}>
        <View style={{ padding: 12, flexDirection: "row", alignItems: "center", gap: 8 }}><Icon sf="doc.text" md="description" size={16} color={colors.secondaryLabel} /><Text selectable numberOfLines={2} style={[type.caption, { flex: 1, color: colors.secondaryLabel }]}>{editor.path}</Text><Text numberOfLines={1} style={[type.caption, { flexShrink: 0, color: text === saved ? colors.tertiaryLabel : colors.accent }]}>{text === saved ? pick({ zh: "已保存", en: "Saved", ja: "保存済み" }) : pick({ zh: "未保存", en: "Unsaved", ja: "未保存" })}</Text></View>
        <TextInput ref={field} multiline value={text} selection={selection} onChangeText={(value) => { setText(value); setPreview(undefined); setSuggestions([]); setRequested(false); }} onSelectionChange={(event) => setSelection(event.nativeEvent.selection)} editable={!busy && online} autoCapitalize="none" autoCorrect={false} selectionColor={colors.accent} accessibilityLabel={pick({ zh: "文件内容", en: "File contents", ja: "ファイルの内容" })} style={{ fontFamily: mono, fontSize: 13, lineHeight: 20, color: colors.codeText, minHeight: 260, maxHeight: 480, padding: 12, paddingTop: 0, textAlignVertical: "top" }} />
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Button title={pick({ zh: "保存文件", en: "Save File", ja: "保存" })} wide busy={operation === "save"} disabled={busy || !online || text === saved} onPress={() => void run(async () => { const result = await link.call("agents.editor", { agent, editorId: editor.editorId, operation: "save", text }); setEditor(result); setSaved(text); }, "save")} />
        <Button title={pick({ zh: "获取建议", en: "Suggest", ja: "提案を取得" })} wide variant="primary" busy={operation === "suggest"} disabled={busy || !online} onPress={() => void run(async () => {
          const lines = text.slice(0, selection.start).split("\n");
          const result = await link.call("agents.editor", { agent, editorId: editor.editorId, operation: "suggest", text, position: { line: lines.length - 1, character: lines.at(-1)!.length } }, 60_000);
          setEditor(result); setSuggestions(result.suggestions ?? []); setRequested(true);
        }, "suggest")} />
      </View>
      {requested && !suggestions.length ? <AcpBanner kind="info" message={pick({ zh: "这个位置暂时没有编辑建议，可以换个位置再试。", en: "No suggestions here. Try another spot.", ja: "この位置には提案がありません。別の位置で試してください。" })} /> : null}
      {suggestions.map((suggestion) => <View key={suggestion.id} style={{ padding: 16, backgroundColor: colors.fill, borderRadius: radius.card, borderCurve: "continuous", gap: 12 }}>
        <Text numberOfLines={2} style={[type.footnote, { color: colors.label }]}>{suggestion.kind === "jump"
          ? pick({ zh: "跳转", en: "Jump", ja: "ジャンプ" })
          : suggestion.kind === "rename"
            ? pick({ zh: `重命名为 ${suggestion.newName}`, en: `Rename to ${suggestion.newName}`, ja: `${suggestion.newName} に名前を変更` })
            : suggestion.kind === "searchAndReplace"
              ? pick({ zh: "搜索替换", en: "Find & Replace", ja: "検索と置換" })
              : pick({ zh: `${suggestion.edits.length} 处编辑`, en: `${suggestion.edits.length} edit${suggestion.edits.length === 1 ? "" : "s"}`, ja: `${suggestion.edits.length} 件の編集` })} · {suggestion.uri}</Text>
        <View style={{ flexDirection: "row", gap: 8 }}><Button title={pick({ zh: "预览修改", en: "Preview", ja: "プレビュー" })} disabled={busy || !online} onPress={() => void run(async () => setPreview((await link.call("agents.editor", { agent, editorId: editor.editorId, operation: "preview", suggestionId: suggestion.id })).preview))} /><Button title={pick({ zh: "忽略", en: "Ignore", ja: "無視" })} variant="plain" disabled={busy || !online} onPress={() => void run(async () => { await link.call("agents.editor", { agent, editorId: editor.editorId, operation: "reject", suggestionId: suggestion.id }); setSuggestions((current) => current.filter((entry) => entry.id !== suggestion.id)); setPreview(undefined); })} /></View>
      </View>)}
      {preview ? <View style={{ gap: 10 }}>
        <Text selectable style={[type.footnote, { color: colors.label }]}>{preview.path}{preview.position ? `:${preview.position.line + 1}` : ""}</Text>
        {preview.kind !== "jump" ? fileChanges([{ type: "diff", path: preview.path, oldText: preview.before, newText: preview.after }]).map((change) => <DiffView key={change.path} change={change} />) : <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "跳转后会打开该位置。", en: "Jumping opens this location.", ja: "ジャンプするとこの位置を開きます。" })}</Text>}
        <Button title={preview.kind === "jump" ? pick({ zh: "跳转到这里", en: "Jump Here", ja: "ここへジャンプ" }) : pick({ zh: "应用修改", en: "Apply", ja: "適用" })} variant="primary" size="large" disabled={busy || !online} onPress={() => void run(async () => {
          const result = await link.call("agents.editor", { agent, editorId: editor.editorId, operation: "apply", previewId: preview.id });
          setEditor(result); setText(result.text ?? ""); setSaved(result.text ?? ""); setPreview(undefined); setSuggestions([]);
          if (result.position) {
            const lines = (result.text ?? "").split("\n");
            const offset = lines.slice(0, result.position.line).reduce((length, line) => length + line.length + 1, 0) + result.position.character;
            setSelection({ start: offset, end: offset });
            requestAnimationFrame(() => field.current?.focus());
          }
        })} />
      </View> : null}
    </>}
  </View></ScrollView>;
}
