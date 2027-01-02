import { transcriptCopy, transcriptTool, mcpTranscriptWidget, compactionLabel, exitResult, isQuietTool, proposedPlan, startedSession, toolAction, toolCommand, toolLabel, toolOutput, toolOutcome, wrapUpOf, type TimelineItem, type ToolOutcome } from "@linkshell/client-core";
import type { ContentBlock } from "@linkshell/wire";
import { memo, useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { router } from "expo-router";
import { Text } from "@/components/fixed-text";
import { describeToolSummary, fileChanges, type FileChange } from "@/lib/describe";
import { baseName, duration } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { pickLocaleText, type Locale } from "@/lib/locale-text";
import { TranscriptWidgetView } from "./widget";
import { TranscriptDocument } from "./document";
import { useTranscript } from "./context";
import { sessionByAppId, useClient } from "@/lib/client";
import { Markdown } from "../markdown";
import { OptionPreview } from "../option-preview";
import { DiffStat } from "@/components/diff-stat";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { normalizeToolOutput } from "@/lib/tool-output";
import { Icon } from "../icon";
import { Attachments } from "./attachments";
import { useTimelineWaiting, useTimelineWrapUp } from "./context";
import { SubagentCard } from "./subagent";
import { WorkflowCard } from "../workflow";

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

const MAX_OUTPUT_LINES = 80;
const EMPTY_CHANGES: FileChange[] = [];

function mediaOf(item: ToolItem): ContentBlock[] {
  return item.content.flatMap((entry) =>
    entry.type === "content" && entry.content.type !== "text" ? [entry.content] : [],
  );
}

/** CUA screenshots stay available in history without duplicating the floating preview. */
function isComputerUse(item: ToolItem): boolean {
  if (item.detail?.type === "mcp") return ["cua_repl", "computer-use", "computer_use"].includes(item.detail.server);
  return /^(?:mcp__)?(?:cua_repl|computer[-_]use)(?:__|[. ·])/.test(item.title);
}

/** Calls that look at the project: their output is all there is to open. */
const EXPLORING = new Set(["read", "list", "search", "find"]);

/** Tool inputs worth showing when the row's subject doesn't already say it all. */
function paramsOf(item: ToolItem, subject: string, locale: Locale): [string, string][] {
  if (item.toolKind === "execute" || item.toolKind === "edit" || item.toolKind === "delete" || item.toolKind === "move") return [];
  const action = toolAction(item);
  if (EXPLORING.has(action) || action === "command" || action === "plan") return [];
  const input = item.rawInput;
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  if (item.detail?.type === "question") return questionParams(input as Record<string, unknown>, locale);
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === null || value === undefined || value === "") continue;
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 1);
    if (!text || text === subject || `“${text}”` === subject) continue;
    entries.push([key, text.length > 600 ? `${text.slice(0, 600)}…` : text]);
    if (entries.length === 8) break;
  }
  return entries;
}

/** Claude's AskUserQuestion, read as what it asks: each question and its options, not its JSON. */
function questionParams(input: Record<string, unknown>, locale: Locale): [string, string][] {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  return questions.flatMap((raw, index): [string, string][] => {
    const question = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    if (typeof question.question !== "string") return [];
    const options = (Array.isArray(question.options) ? question.options : []).flatMap((entry) => {
      const option = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      if (typeof option.label !== "string") return [];
      return [`· ${option.label}${typeof option.description === "string" && option.description ? `：${option.description}` : ""}`];
    });
    const header = typeof question.header === "string" && question.header
      ? question.header
      : pickLocaleText(locale, { zh: `问题 ${index + 1}`, en: `Question ${index + 1}`, ja: `質問 ${index + 1}` });
    const multi = question.multiSelect === true ? pickLocaleText(locale, { zh: "（可多选）", en: " (choose any)", ja: "（複数選択可）" }) : "";
    return [[`${header}${multi}`, [question.question, ...options].join("\n")]];
  });
}

/** A failed command's exit code, for the row's right edge. */
function exitCodeOf(item: ToolItem): number | undefined {
  const raw = item.rawOutput as Record<string, unknown> | undefined;
  return raw && typeof raw.exitCode === "number" && raw.exitCode !== 0 ? raw.exitCode : undefined;
}

function tail(text: string, limit: number): { text: string; hidden: number } {
  const lines = normalizeToolOutput(text).replace(/\n+$/, "").split("\n");
  if (lines.length <= limit) return { text: lines.join("\n"), hidden: 0 };
  return { text: lines.slice(-limit).join("\n"), hidden: lines.length - limit };
}

export function DiffView({
  change,
  maxLines = 200,
  lineComments,
  onPressLine,
}: {
  change: FileChange;
  maxLines?: number;
  lineComments?: Record<number, string>;
  onPressLine?: (lineIndex: number, lineText: string) => void;
}) {
  const lines = change.lines.slice(0, maxLines);
  const { pick } = useLocale();
  // A comment is prose: it wraps at the width on screen, not at the longest code line's.
  // The box's width comes from its parent, never from what is drawn in it, so this settles in one pass.
  const [viewport, setViewport] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const width = Math.round(event.nativeEvent.layout.width);
    setViewport((current) => (current === width ? current : width));
  }, []);
  return (
    <View onLayout={lineComments ? onLayout : undefined} style={{ backgroundColor: colors.code, borderRadius: radius.control, borderCurve: "continuous", overflow: "hidden" }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ minWidth: "100%" }}>
        <View style={{ paddingVertical: 6, minWidth: "100%" }}>
          {lines.map((line, index) => {
            if (line === "@@") {
              return (
                <Text key={index} style={{ fontFamily: mono, fontSize: 12, lineHeight: 18, color: colors.tertiaryLabel, paddingHorizontal: 10 }}>
                  ⋯
                </Text>
              );
            }
            const sign = line[0];
            const added = sign === "+";
            const removed = sign === "-";
            const comment = lineComments?.[index];
            const rowText = (
              <Text
                selectable={!onPressLine}
                style={{
                  fontFamily: mono,
                  fontSize: 12,
                  lineHeight: 18,
                  paddingHorizontal: 10,
                  color: added ? colors.diffAddText : removed ? colors.diffDelText : colors.codeText,
                  backgroundColor: comment ? colors.accentSoft : added ? colors.diffAdd : removed ? colors.diffDel : undefined,
                }}
              >
                {added ? "+ " : removed ? "− " : "  "}
                {line.slice(1) || " "}
              </Text>
            );
            if (!onPressLine) return <View key={index}>{rowText}</View>;
            return (
              <View key={index}>
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    onPressLine(index, line);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={pick({
                    zh: `批注代码行：${line.slice(1).trim() || "空行"}`,
                    en: `Comment on line: ${line.slice(1).trim() || "empty line"}`,
                    ja: `行にコメント：${line.slice(1).trim() || "空行"}`,
                  })}
                >
                  {rowText}
                </Pressable>
                {comment ? (
                  <Pressable
                    onPress={() => {
                      haptics.selection();
                      onPressLine(index, line);
                    }}
                    style={{
                      width: viewport > 20 ? viewport - 20 : undefined,
                      marginHorizontal: 10,
                      marginVertical: 4,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: radius.chip,
                      borderCurve: "continuous",
                      backgroundColor: colors.accentSoft,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Icon sf="text.bubble.fill" md="comment" size={12} color={colors.accent} />
                    <Text style={[type.caption, { color: colors.accent, fontWeight: "600", flex: 1 }]}>
                      {pick({ zh: `批注：${comment}`, en: `Comment: ${comment}`, ja: `コメント：${comment}` })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
          {change.lines.length > maxLines ? (
            <Text style={[type.caption, { color: colors.tertiaryLabel, paddingHorizontal: 10, paddingTop: 4 }]}>
              {pick({
                zh: `还有 ${change.lines.length - maxLines} 行 · 在「改动」里查看全部`,
                en: `${change.lines.length - maxLines} more lines · See all in Changes`,
                ja: `残り ${change.lines.length - maxLines} 行 · 「変更」ですべて表示`,
              })}
            </Text>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

/** Width of the glyph column; bodies indent to the text after it. */
export const GLYPH = 18;
/** Every folding line of work (a call, a run of steps, a turn's work, a thought) is this tall; the slop makes the target 44. */
export const ROW_HEIGHT = 28;
export const ROW_SLOP = { top: 8, bottom: 8 } as const;

/** The row's glyph, its left edge on the reading edge the message text starts from. */
export function RowGlyph({ children }: { children: React.ReactNode }) {
  return <View style={{ width: GLYPH, height: ROW_HEIGHT, alignItems: "flex-start", justifyContent: "center" }}>{children}</View>;
}

/** The disclosure arrow at the row's trailing edge: it turns down when the row is open. */
export function RowChevron({ open }: { open: boolean }) {
  return (
    <View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}>
      <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.quaternaryLabel} weight="semibold" />
    </View>
  );
}

function StatusGlyph({ outcome, waiting }: { outcome: ToolOutcome; waiting: boolean }) {
  const { pick } = useLocale();
  if (waiting) return <Text style={[type.footnote, { color: colors.waiting, fontWeight: "600" }]}>{pick({ zh: "等你确认", en: "Approve?", ja: "承認待ち" })}</Text>;
  if (outcome === "running") return <ActivityIndicator size="small" color={colors.secondaryLabel} />;
  if (outcome === "declined" || outcome === "cancelled" || outcome === "stopped") return <Icon sf="minus.circle" md="do_not_disturb_on" size={15} color={colors.secondaryLabel} />;
  if (outcome === "failed") return <Icon sf="exclamationmark.circle" md="error_outline" size={15} color={colors.secondaryLabel} />;
  return null;
}

/** One tool call: a single quiet line that opens to show its output or diff. */
export const ToolCall = memo(function ToolCall({ item }: { item: ToolItem }) {
  const { locale, pick } = useLocale();
  const action = toolAction(item);
  if (action === "compaction") return <Divider text={compactionLabel(item, locale)} busy={item.status === "in_progress"} />;
  if (action === "chapter") return <Divider text={toolLabel(item, locale).subject ?? pick({ zh: "新章节", en: "New chapter", ja: "新しい章" })} strong />;
  if (action === "wrap_up") return <WrapUpCard item={item} />;
  if (action === "start_session") return <SessionCard item={item} />;
  if (item.detail?.type === "subagent" && item.detail.workflow) return <WorkflowCard item={item} />;
  if (item.detail?.type === "subagent" && item.detail.action === "spawn") return <SubagentCard item={item} />;
  return <ToolRow item={item} />;
});

/** A marker in the conversation (the context compacted, a new chapter): a hairline with the words in its middle. */
function Divider({ text, busy = false, strong = false }: { text: string; busy?: boolean; strong?: boolean }) {
  const rule = <View style={{ flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.separator }} />;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 28 }} accessible accessibilityLabel={text}>
      {rule}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "80%" }}>
        {busy ? <ActivityIndicator size="small" color={colors.tertiaryLabel} style={{ transform: [{ scale: 0.7 }], width: 12, height: 12 }} /> : null}
        <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: strong ? "600" : "400", flexShrink: 1, textAlign: "center" }]}>{text}</Text>
      </View>
      {rule}
    </View>
  );
}

/**
 * The Claude app's end-of-turn box: its recap, the question it leaves, and its buttons. While it is
 * the open box (the last, nobody has written since), a reply button sends its words as the next
 * message, as the app's does; the app's own actions (commit, create a PR…) are done in the app.
 */
function WrapUpCard({ item }: { item: ToolItem }) {
  const { pick, locale } = useLocale();
  const box = wrapUpOf(item, locale);
  const wrapUp = useTimelineWrapUp();
  const online = useClient((state) => state.status === "online");
  const open = !!wrapUp && wrapUp.open === item.id;
  // Scope local state to `item.id` so LegendList view recycling never leaks send status across rows.
  const [cardState, setCardState] = useState<{ itemId: string; sending?: number; sent?: number; error?: string }>(() => ({
    itemId: item.id,
  }));
  const sending = cardState.itemId === item.id ? cardState.sending : undefined;
  const sent = cardState.itemId === item.id ? cardState.sent : undefined;
  const error = cardState.itemId === item.id ? cardState.error : undefined;
  const send = async (index: number, message: string) => {
    if (!wrapUp || sending !== undefined || sent !== undefined) return;
    const targetId = item.id;
    haptics.selection();
    setCardState({ itemId: targetId, sending: index, sent: undefined, error: undefined });
    try {
      await wrapUp.reply(message);
      setCardState((current) => (current.itemId === targetId ? { itemId: targetId, sent: index } : current));
    } catch (reason) {
      const messageText = reason instanceof Error ? reason.message : String(reason);
      setCardState((current) => (current.itemId === targetId ? { itemId: targetId, error: messageText } : current));
    }
  };
  return (
    <View style={{ backgroundColor: colors.inset, borderRadius: radius.card, borderCurve: "continuous", padding: 14, gap: 8 }}>
      <Text style={[type.caption, { color: colors.tertiaryLabel, fontWeight: "600" }]}>{pick({ zh: "已收尾", en: "Wrapped up", ja: "まとめ" })}</Text>
      {box.recap ? <Markdown text={box.recap} /> : null}
      {box.ask ? <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{box.ask}</Text> : null}
      {box.actions.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {box.actions.map((action, index) => {
            const message = action.message;
            if (open && message !== undefined) {
              const primary = index === 0;
              const disabled = !online || sending !== undefined || sent !== undefined;
              return (
                <Pressable
                  key={index}
                  disabled={disabled}
                  onPress={() => void send(index, message)}
                  accessibilityRole="button"
                  accessibilityLabel={action.label}
                  accessibilityHint={pick({ zh: `发送：${message}`, en: `Sends: ${message}`, ja: `送信：${message}` })}
                  accessibilityState={{ disabled, selected: sent === index }}
                  style={({ pressed }) => ({
                    flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, borderRadius: 999, paddingHorizontal: 14,
                    // The suggested reply is the one filled button, on accentFill like every primary one.
                    backgroundColor: primary ? colors.accentFill : "transparent",
                    borderWidth: primary ? 0 : StyleSheet.hairlineWidth, borderColor: colors.separator,
                    opacity: pressed ? 0.6 : disabled && sent !== index ? 0.4 : 1,
                  })}
                >
                  {sending === index ? <ActivityIndicator size="small" color={primary ? colors.onAccent : colors.secondaryLabel} /> : null}
                  <Text style={[type.footnote, { color: primary ? colors.onAccent : colors.label, fontWeight: "600" }]}>{action.label}</Text>
                </Pressable>
              );
            }
            return (
              <View key={index} style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: colors.separator, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 }}>
                <Text style={[type.caption, { color: colors.secondaryLabel }]}>{action.label}</Text>
              </View>
            );
          })}
        </View>
      ) : null}
      {error ? <Text style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
    </View>
  );
}

const SESSION_STATES = {
  starting: { zh: "正在启动", en: "Starting", ja: "起動中" },
  started: { zh: "已启动", en: "Started", ja: "起動済み" },
  proposed: { zh: "已提议，等你开始", en: "Proposed, waiting for you", ja: "提案済み・開始待ち" },
  failed: { zh: "启动失败", en: "Failed to start", ja: "起動に失敗" },
} as const;

/** A session the Claude app started from this one: opens it when this computer has it. */
function SessionCard({ item }: { item: ToolItem }) {
  const { pick, locale } = useLocale();
  const started = startedSession(item, locale);
  const target = useClient((state) => (sessionByAppId(state.sessions, started.appId)));
  const stateText = pick(SESSION_STATES[started.state]);
  return (
    <Pressable
      disabled={!target}
      onPress={() => {
        haptics.selection();
        if (target) router.push({ pathname: "/session/[id]", params: { id: target.id } });
      }}
      accessibilityRole={target ? "button" : undefined}
      accessibilityLabel={pick({ zh: `${started.title}，${stateText}`, en: `${started.title}, ${stateText}`, ja: `${started.title}、${stateText}` })}
      style={{ flexDirection: "row", alignItems: "center", gap: 10, alignSelf: "flex-start", maxWidth: "100%", backgroundColor: colors.inset, borderRadius: radius.card, borderCurve: "continuous", paddingHorizontal: 12, paddingVertical: 9 }}
    >
      {started.state === "starting" ? <ActivityIndicator size="small" color={colors.secondaryLabel} /> : <Icon sf="plus.bubble" md="add_comment" size={14} color={colors.secondaryLabel} />}
      <View style={{ flexShrink: 1, gap: 1 }}>
        <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "500" }]}>{started.title}</Text>
        <Text style={[type.caption, { color: started.state === "failed" ? colors.danger : colors.tertiaryLabel }]}>{stateText}</Text>
      </View>
      {target ? <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.quaternaryLabel} weight="semibold" /> : null}
    </Pressable>
  );
}

function ToolRow({ item }: { item: ToolItem }) {
  // Key expansion by `item.id` so LegendList view recycling resets immediately with zero stale frame.
  const [openId, setOpenId] = useState<string | null>(null);
  const open = openId === item.id;
  const { locale, pick } = useLocale();
  const adapter = useTranscript();
  const { label, fields, emphasis, markdown, previews } = transcriptTool(adapter, item, locale);
  const described = useMemo(() => describeToolSummary(item, locale, label), [item, locale, label]);
  const widget = adapter.turn !== "default" ? mcpTranscriptWidget(item) : undefined;
  const { added, removed, hasDiff } = described.changeSummary;
  const output = toolOutput(item);
  const held = useTimelineWaiting().has(item.id);
  const running = item.status === "in_progress" || item.status === "pending";
  // Held for permission, it isn't running: no spinner, the waiting colour instead.
  const waiting = running && held;
  const outcome = toolOutcome(item);
  const media = mediaOf(item);
  const images = media.filter((block) => block.type !== "resource_link");
  const links = media.filter((block) => block.type === "resource_link");
  const collapsedImages = isComputerUse(item);
  const params = useMemo(() => {
    // New adapters only expose selected details. Keep the legacy argument view
    // for tools without a specialized presentation.
    if (!fields?.length) return paramsOf(item, described.subject, locale);
    return fields;
  }, [item, described.subject, locale, fields]);
  const terminal = item.content.some((entry) => entry.type === "terminal");
  const exitCode = exitCodeOf(item);
  const action = toolAction(item);
  const command = action === "command" ? toolCommand(item) : undefined;
  const plan = action === "plan" || (adapter.artifactPath && item.name === "exit_plan_mode")
    ? proposedPlan(item) : undefined;
  // Reading a file or listing a directory has nothing more to show; a search shows its matches.
  const details = !!output || !!command || !!plan || !!markdown || links.length > 0 || params.length > 0 || terminal || hasDiff || (collapsedImages && images.length > 0);
  const hasBody = adapter.turn !== "default" ? details : isQuietTool(item)
    ? false
    : EXPLORING.has(action)
      ? !!output
      : (collapsedImages && images.length > 0) || hasDiff || !!output || !!command || !!plan || links.length > 0 || params.length > 0 || (terminal && !output);
  const showDiff = open && hasDiff && (!markdown || emphasis !== "artifact" || adapter.verbose);
  const changes = useMemo(() => showDiff ? fileChanges(item.content) : EMPTY_CHANGES, [showDiff, item.content]);
  const tone = waiting ? colors.waiting : running ? colors.running : colors.secondaryLabel;

  return (
    <View style={{ gap: 6 }}>
      <Pressable
        disabled={!hasBody}
        onPress={() => {
          haptics.selection();
          setOpenId((current) => (current === item.id ? null : item.id));
        }}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${described.verb}${described.subject}${described.suffix ?? ""}`}
        hitSlop={ROW_SLOP}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "flex-start", gap: 8, minHeight: ROW_HEIGHT, opacity: pressed ? 0.6 : 1 })}
      >
        {/* A bare glyph, not a tile: a run of tool calls should read as lines, not a stack of boxes. */}
        <RowGlyph>
          <Icon {...described.glyph} size={14} color={tone} />
        </RowGlyph>
        {/* Quieter than the reply it sits beside: only a call at work takes the label colour. */}
        <Text numberOfLines={emphasis ? 3 : 1} style={[type.subhead, { flex: 1, paddingVertical: 4, color: running ? colors.label : colors.secondaryLabel }, emphasis && { fontWeight: "600" }]}>
          {described.verb}
          <Text style={described.code ? { fontFamily: mono, fontSize: 13 } : { fontWeight: "500" }}>
            {described.subject}
          </Text>
          {described.suffix}
        </Text>
        <View style={{ minHeight: ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: 8 }}>
        {added || removed ? (
          <Text style={[type.footnote, { fontVariant: ["tabular-nums"], fontWeight: "600" }]}>
            <DiffStat added={added} removed={removed} />
          </Text>
        ) : exitCode !== undefined ? (
          <Text style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>{pick({ zh: `退出码 ${exitCode}`, en: `Exit ${exitCode}`, ja: `終了コード ${exitCode}` })}</Text>
        ) : described.note ? (
          <Text style={[type.footnote, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{described.note}</Text>
        ) : action !== "command" && item.endedTs && item.endedTs - item.ts >= 2000 ? (
          <Text style={[type.footnote, { color: colors.tertiaryLabel }]}>{duration(item.endedTs - item.ts)}</Text>
        ) : null}
        {exitCode === undefined ? <StatusGlyph outcome={outcome} waiting={waiting} /> : null}
        {hasBody && !running ? <RowChevron open={open} /> : null}
        </View>
      </Pressable>

      {widget?.type === "mcp" ? <TranscriptWidgetView key={JSON.stringify([item.id, widget.server, widget.connector, widget.uri])} widget={widget} /> : null}
      {images.length > 0 && (!collapsedImages || open) ? (
        <View style={{ marginLeft: GLYPH + 8 }}>
          <Attachments blocks={images} thumb={96} />
        </View>
      ) : null}

      {open ? (
        // Room under an opened body, so the next step doesn't sit on it.
        <View style={{ marginLeft: GLYPH + 8, gap: 8, paddingBottom: 6 }}>
          {params.length ? <ParamsBlock entries={params} prose={item.detail?.type === "question"} /> : null}
          {previews?.map((preview, index) => <OptionPreview key={index} {...preview} />)}
          {changes.map((change) => (
            <View key={change.path} style={{ gap: 4 }}>
              {changes.length > 1 ? (
                <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "600" }]}>{baseName(change.path)}</Text>
              ) : null}
              <DiffView change={change} maxLines={60} />
            </View>
          ))}
          {command ? <CommandBlock item={item} command={command} output={output} /> : null}
          {plan || markdown ? adapter.turn !== "default" && item.status === "completed" && (plan || emphasis === "artifact") ? (
            <TranscriptDocument text={plan || markdown || ""} path={adapter.artifactPath?.(item)} source={adapter.artifactPath?.(item) ?? transcriptCopy(locale).plan} />
          ) : <Markdown text={plan || markdown || ""} /> : null}
          {output && !command && !plan && (adapter.turn !== "default" || !hasDiff) ? <OutputBlock text={output} /> : null}
          {terminal && !output ? (
            <Text style={[type.footnote, { color: colors.tertiaryLabel }]}>{pick({ zh: "输出在电脑的终端里", en: "Output is in the computer's terminal", ja: "出力は PC のターミナルにあります" })}</Text>
          ) : null}
          {links.length ? <Attachments blocks={links} /> : null}
        </View>
      ) : null}
    </View>
  );
}

function ParamsBlock({ entries, prose }: { entries: [string, string][]; prose?: boolean }) {
  return (
    <View style={{ backgroundColor: colors.inset, borderRadius: radius.control, borderCurve: "continuous", paddingHorizontal: 12, paddingVertical: 9, gap: 7 }}>
      {entries.map(([key, value], index) => (
        <View key={`${index}:${key}`} style={{ gap: 1 }}>
          <Text style={[type.caption, { color: colors.tertiaryLabel, fontWeight: "600" }]}>{key}</Text>
          <Text selectable style={[type.footnote, { color: colors.label, fontFamily: !prose && (value.includes("\n") || value.startsWith("{") || value.startsWith("[")) ? mono : undefined }]}>
            {value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** A command as it ran: the command, what it printed, and how it ended. */
function CommandBlock({ item, command, output }: { item: ToolItem; command: string; output: string }) {
  const { locale } = useLocale();
  const ended = exitResult(item, locale);
  const normalizedCommand = useMemo(() => normalizeToolOutput(command), [command]);
  return (
    <View style={{ gap: 4 }}>
      <View style={{ backgroundColor: colors.code, borderRadius: radius.control, borderCurve: "continuous", paddingVertical: 8, gap: 6, overflow: "hidden" }}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexGrow: 1, minWidth: "100%" }}>
          <View style={{ flexGrow: 1, minWidth: "100%", paddingHorizontal: 10 }}>
            <Text selectable style={{ fontFamily: mono, fontSize: 12, lineHeight: 18, color: colors.codeText, flexShrink: 0 }}>
              <Text style={{ color: colors.tertiaryLabel }}>$ </Text>
              {normalizedCommand}
            </Text>
          </View>
        </ScrollView>
        {output ? <OutputLines text={output} /> : null}
      </View>
      {ended ? <Text style={[type.caption, { alignSelf: "flex-end", color: ended.ok ? colors.tertiaryLabel : colors.secondaryLabel }]}>{ended.text}</Text> : null}
    </View>
  );
}

function OutputLines({ text }: { text: string }) {
  const [limit, setLimit] = useState(MAX_OUTPUT_LINES);
  const { text: shown, hidden } = useMemo(() => tail(text, limit), [text, limit]);
  const { pick } = useLocale();
  return (
    <>
      {hidden || limit > MAX_OUTPUT_LINES ? (
        <Pressable accessibilityRole="button" hitSlop={6} onPress={() => setLimit(hidden ? limit + 200 : MAX_OUTPUT_LINES)}>
          <Text style={[type.caption, { color: colors.accent, paddingHorizontal: 10, paddingBottom: 6 }]}>
            {hidden ? pick({ zh: `查看更早的输出（还有 ${hidden} 行）`, en: `Show earlier output (${hidden} lines left)`, ja: `前の出力を表示（残り ${hidden} 行）` }) : pick({ zh: "收起", en: "Collapse", ja: "折りたたむ" })}
          </Text>
        </Pressable>
      ) : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexGrow: 1, minWidth: "100%" }}>
        <View style={{ flexGrow: 1, minWidth: "100%", paddingHorizontal: 10 }}>
          <Text selectable style={{ fontFamily: mono, fontSize: 12, lineHeight: 18, color: colors.codeText, flexShrink: 0 }}>
            {shown}
          </Text>
        </View>
      </ScrollView>
    </>
  );
}

function OutputBlock({ text }: { text: string }) {
  return (
    <View style={{ backgroundColor: colors.code, borderRadius: radius.control, borderCurve: "continuous", paddingVertical: 8, overflow: "hidden" }}>
      <OutputLines text={text} />
    </View>
  );
}
