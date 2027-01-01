import {
  isImageResource,
  transcriptCopy,
  transcriptParts,
  widgetCopy,
  permissionOutcomeOf,
  presentError,
  reconnectLabel,
  reconnectOf,
  turnModeLabel,
  turnModeOf,
  type TimelineItem,
} from "@linkshell/client-core";
import type { UserContext } from "@linkshell/wire";
import * as Clipboard from "expo-clipboard";
import { memo, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { Text } from "@/components/fixed-text";
import { OwnedFloatingMenu, type FloatingMenuHandle } from "@/components/app-menu";
import { QuoteCard } from "@/components/quote-card";
import { chatLinks } from "@/lib/chat-links";
import { openLink, useLinkBase } from "@/lib/links";
import { parseQuotedUserMessage } from "@/lib/composer-quotes";
import { duration } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { pickLocaleText, type Locale } from "@/lib/locale-text";
import { AnimatedChevron, fadeEntering, fadeExiting } from "@/lib/motion";
import { showToast } from "@/lib/toast";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { Icon } from "../icon";
import { Markdown } from "../markdown";
import { Attachments, LinkChip } from "./attachments";
import { GLYPH } from "./tool-call";
import { TranscriptWidgetView } from "./widget";
import { DocumentQuote, TranscriptDocument } from "./document";
import { AgentInbox } from "./agent-inbox";
import { useTranscript, useTimelineComposerActions, useTimelineFork, useTimelineQuestions, useTimelineSession, useTimelineSide, useTimelineWaiting } from "./context";
import { useClient } from "@/lib/client";
import { automationMessage, cleanAgentHeartbeatText, questionReplies, userEventLabel, userMessageView } from "@/lib/user-message";

type Of<K extends TimelineItem["kind"]> = Extract<TimelineItem, { kind: K }>;

const LONG_MESSAGE_LINES = 8;
const EMPTY_PICKED: Record<string, string> = {};

/** What a client attached to a message, by kind (the same kinds the web shows). */
const CONTEXT_GLYPHS: Record<UserContext["kind"], Pick<ComponentProps<typeof Icon>, "sf" | "md">> = {
  file: { sf: "doc.text", md: "description" },
  image: { sf: "photo", md: "image" },
  pasted: { sf: "doc.on.clipboard", md: "content_paste" },
  selection: { sf: "text.cursor", md: "text_select_start" },
  comments: { sf: "text.bubble", md: "comment" },
  checks: { sf: "exclamationmark.circle", md: "error" },
  annotations: { sf: "highlighter", md: "ink_highlighter" },
  browser: { sf: "globe", md: "language" },
  review: { sf: "checklist", md: "rule" },
  "pull-request": { sf: "arrow.triangle.pull", md: "merge_type" },
  merge: { sf: "arrow.triangle.merge", md: "merge" },
  history: { sf: "clock.arrow.circlepath", md: "history" },
  other: { sf: "paperclip", md: "attach_file" },
};

export const UserMessage = memo(function UserMessage({
  item,
  onFailedPress,
}: {
  item: Of<"user">;
  onFailedPress?: (item: Of<"user">) => void;
}) {
  const { pick, locale, t } = useLocale();
  const reduced = useReducedMotion();
  const composerActions = useTimelineComposerActions();
  const fork = useTimelineFork();
  // The way this message asked the agent to work its turn (Boost, Swarm, Teamwork…).
  const sessionId = useTimelineSession();
  const base = useLinkBase();
  const reportedMode = useClient((state) => (sessionId ? state.views[sessionId]?.turnModes?.[item.id] : undefined));
  const turnMode = turnModeOf(reportedMode ? { turnModes: { [item.id]: reportedMode } } : undefined, item);
  // Key local toggle state by `item.id` so LegendList view recycling never leaks state across rows.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [actionsOpenId, setActionsOpenId] = useState<string | null>(null);
  const menuRef = useRef<FloatingMenuHandle>(null);
  const expanded = expandedId === item.id;
  const actionsOpen = actionsOpenId === item.id;
  const toggleExpanded = () => setExpandedId((current) => (current === item.id ? null : item.id));
  const toggleActions = () => setActionsOpenId((current) => (current === item.id ? null : item.id));
  const automation = automationMessage(item.blocks);
  // The words, not the envelope around them; what came with them shows as chips above the bubble.
  const view = userMessageView(item.blocks);
  const raw = view.text;
  const replies = questionReplies(raw);
  const text = replies ? replies.map((reply) => reply.answer || pick({ zh: "已跳过", en: "Skipped", ja: "スキップ" })).join("\n\n") : raw;
  const parsedQuotes = useMemo(() => (replies ? { quotes: [] as string[], body: text } : parseQuotedUserMessage(text)), [replies, text]);
  const bodyText = parsedQuotes.body;
  const isImageLink = (block: (typeof item.blocks)[number]) =>
    block.type === "resource_link" && block.kind !== "skill" && isImageResource(block.uri, block.mimeType);
  const images = item.blocks.filter((block) => block.type === "image" || block.type === "audio" || block.type === "resource" || isImageLink(block));
  const links = item.blocks.filter((block) => block.type === "resource_link" && !isImageLink(block));
  // A slash command or skill the user ran: `/review src`, `/pdf`.
  const command = /^\/[\w:-]+(?=\s|$)/.exec(bodyText);
  const message = command ? bodyText.slice(command[0].length) : bodyText;
  const targets = useMemo(() => chatLinks(message), [message]);
  const long = bodyText.length > 900 || bodyText.split("\n").length > LONG_MESSAGE_LINES;
  const actionText = (bodyText || text).trim();
  const canShowActions = !item.failed && !item.pending && actionText.length > 0;

  const handleCopy = () => {
    if (!actionText) return;
    void Clipboard.setStringAsync(actionText);
    haptics.success();
    showToast({ id: "user-copy", message: t("common.copied"), tone: "ok", durationMs: 1800 });
    setActionsOpenId(null);
  };
  const handleQuote = () => {
    if (!actionText || !composerActions) return;
    haptics.selection();
    composerActions.quote(actionText);
    setActionsOpenId(null);
  };
  const handleReuse = () => {
    if (!actionText || !composerActions) return;
    haptics.selection();
    composerActions.reuse(actionText);
    setActionsOpenId(null);
  };

  if (item.agentMessages?.length) return <View style={{ gap: 10 }}>{item.agentMessages.map((message, index) => <AgentInbox key={`${message.sender}:${index}`} message={message} />)}</View>;
  if (view.event) return <Text style={[type.caption, { color: colors.tertiaryLabel, textAlign: "center", paddingVertical: 4 }]}>{userEventLabel(view.event)}</Text>;
  if (view.shell || view.output !== undefined) {
    // A command run from the prompt (`!`), or what a local slash command printed: the person's, in the terminal's type.
    const output = view.shell ? [view.shell.stdout, view.shell.stderr].filter(Boolean).join("\n") : view.output;
    return (
      <View style={{ alignItems: "flex-end", gap: 6 }}>
        {view.shell?.command ? (
          <View style={{ maxWidth: "86%", backgroundColor: colors.userBubble, borderRadius: radius.card, borderBottomRightRadius: radius.chip, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.separator, paddingHorizontal: 12, paddingVertical: 7 }}>
            <Text selectable style={{ fontFamily: mono, fontSize: 13, lineHeight: 18, color: colors.label, textAlign: "left" }}>
              <Text style={{ color: colors.secondaryLabel }}>! </Text>{view.shell.command}
            </Text>
          </View>
        ) : null}
        {output ? (
          <View style={{ maxWidth: "86%", backgroundColor: colors.inset, borderRadius: radius.control, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.separator, paddingHorizontal: 12, paddingVertical: 8 }}>
            <Text selectable numberOfLines={expanded ? undefined : LONG_MESSAGE_LINES} onPress={toggleExpanded} style={{ fontFamily: mono, fontSize: 12, lineHeight: 17, color: colors.secondaryLabel, textAlign: "left" }}>{output}</Text>
          </View>
        ) : null}
      </View>
    );
  }

  const menuActions = [
    ...(actionText ? [{ id: "copy", title: t("common.copy"), image: "doc.on.doc" }] : []),
    ...(actionText && composerActions ? [{ id: "quote", title: pick({ zh: "引用", en: "Quote", ja: "引用" }), image: "quote.opening" }] : []),
    ...(actionText && composerActions ? [{ id: "reuse", title: pick({ zh: "重新填入编辑", en: "Edit in composer", ja: "入力欄に再入力" }), image: "square.and.pencil" }] : []),
    ...(fork && !item.pending && !item.failed ? [{ id: "fork", title: pick({ zh: "从这里分叉", en: "Fork from here", ja: "ここからフォーク" }), image: "arrow.triangle.branch" }] : []),
    ...(long ? [{ id: "expand", title: expanded ? pick({ zh: "收起", en: "Show less", ja: "閉じる" }) : pick({ zh: "展开全部", en: "Show all", ja: "すべて表示" }), image: expanded ? "chevron.up" : "chevron.down" }] : []),
  ];

  const bubbleContent = (
    <Pressable
      disabled={!item.failed && !long && !canShowActions}
      onPress={() => {
        if (item.failed) {
          onFailedPress?.(item);
        } else if (long) {
          haptics.selection();
          toggleExpanded();
        } else if (canShowActions) {
          haptics.selection();
          toggleActions();
        }
      }}
      onLongPress={menuActions.length ? () => menuRef.current?.open() : undefined}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, maxWidth: menuActions.length ? "100%" : "86%" }}
    >
      {item.failed ? <Icon sf="exclamationmark.circle.fill" md="error" size={20} color={colors.danger} /> : null}
      <View
        style={{
          flexShrink: 1,
          minWidth: 0,
          backgroundColor: colors.userBubble,
          borderRadius: radius.card,
          borderBottomRightRadius: radius.chip,
          borderCurve: "continuous",
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.separator,
          paddingHorizontal: 14,
          paddingVertical: 10,
          opacity: item.pending && !item.accepted ? 0.65 : 1,
          gap: 7,
        }}
      >
        {automation ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Icon sf="clock.arrow.circlepath" md="schedule" size={12} color={colors.secondaryLabel} />
            <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontWeight: "600", flexShrink: 1 }]}>
              {automation.title || (automation.automationId
                ? `${pick({ zh: "定时任务", en: "Scheduled task", ja: "定期タスク" })} · ${automation.automationId}`
                : pick({ zh: "定时任务", en: "Scheduled task", ja: "定期タスク" }))}
            </Text>
          </View>
        ) : null}
        {links.map((link, index) => (link.type === "resource_link" ? <LinkChip key={index} block={link} onBubble /> : null))}
        {replies?.map((reply, index) => (
          <Text key={index} numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel, textAlign: "left" }]}>
            {reply.question}
          </Text>
        ))}
        {parsedQuotes.quotes.length > 0 ? (
          <View style={{ gap: 5 }}>
            {parsedQuotes.quotes.map((quoteText, index) => (
              <QuoteCard key={index} text={quoteText} variant="bubble" animated={false} />
            ))}
          </View>
        ) : null}
        {bodyText ? (
          <Text
            selectable={!long || expanded}
            numberOfLines={long && !expanded ? LONG_MESSAGE_LINES : undefined}
            style={[type.chat, { color: colors.label, textAlign: "left" }]}
          >
            {command ? (
              <Text style={{ fontWeight: "700" }}>{command[0]}</Text>
            ) : null}
            {targets.map(({ start, end, url }, index) => [
              message.slice(targets[index - 1]?.end ?? 0, start),
              <Text
                key={start}
                accessibilityRole="link"
                style={{ color: colors.accent, textDecorationLine: "underline" }}
                onPress={(event) => {
                  event.stopPropagation();
                  openLink(url, base, sessionId);
                }}
              >{message.slice(start, end)}</Text>,
            ])}
            {message.slice(targets.at(-1)?.end ?? 0)}
          </Text>
        ) : null}
        {long ? (
          <Text style={[type.footnote, { color: colors.accent, fontWeight: "600", textAlign: "left" }]}>
            {expanded ? pick({ zh: "收起", en: "Show less", ja: "閉じる" }) : pick({ zh: "展开全部", en: "Show all", ja: "すべて表示" })}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );

  return (
    <View style={{ alignItems: "flex-end", gap: 4 }}>
      {turnMode ? <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>{turnModeLabel(turnMode, locale)}</Text> : null}
      {view.context.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, maxWidth: "86%" }}>
          {view.context.map((entry, index) => (
            <View key={index} accessibilityLabel={entry.detail ? `${entry.label}，${entry.detail}` : entry.label} style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: 220, paddingHorizontal: 8, height: 24, borderRadius: radius.chip, borderCurve: "continuous", backgroundColor: colors.inset }}>
              <Icon sf={CONTEXT_GLYPHS[entry.kind].sf} md={CONTEXT_GLYPHS[entry.kind].md} size={11} color={colors.secondaryLabel} />
              <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, flexShrink: 1 }]}>{entry.label}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {images.length ? <Attachments blocks={images} align="end" thumb={116} /> : null}
      {text || links.length || automation ? (
        menuActions.length > 0 ? (
          <OwnedFloatingMenu
            handle={menuRef}
            style={{ maxWidth: "86%" }}
            actions={menuActions}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "copy") handleCopy();
              else if (nativeEvent.event === "quote") handleQuote();
              else if (nativeEvent.event === "reuse") handleReuse();
              else if (nativeEvent.event === "fork") fork?.(item.id);
              else if (nativeEvent.event === "expand") toggleExpanded();
            }}
          >
            {bubbleContent}
          </OwnedFloatingMenu>
        ) : (
          bubbleContent
        )
      ) : null}
      {actionsOpen && canShowActions ? (
        <Animated.View
          entering={fadeEntering(reduced)}
          exiting={fadeExiting(reduced)}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6, paddingTop: 2 }}
        >
          <Pressable
            onPress={handleCopy}
            accessibilityRole="button"
            accessibilityLabel={t("common.copy")}
            hitSlop={6}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: 28,
              paddingHorizontal: 9,
              borderRadius: radius.chip,
              borderCurve: "continuous",
              backgroundColor: colors.fill,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon sf="doc.on.doc" md="content_copy" size={12} color={colors.secondaryLabel} />
            <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>{t("common.copy")}</Text>
          </Pressable>
          {composerActions ? (
            <>
              <Pressable
                onPress={handleQuote}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "引用消息", en: "Quote message", ja: "メッセージを引用" })}
                hitSlop={6}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  height: 28,
                  paddingHorizontal: 9,
                  borderRadius: radius.chip,
                  borderCurve: "continuous",
                  backgroundColor: colors.fill,
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                <Icon sf="quote.opening" md="format_quote" size={12} color={colors.secondaryLabel} />
                <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                  {pick({ zh: "引用", en: "Quote", ja: "引用" })}
                </Text>
              </Pressable>
              <Pressable
                onPress={handleReuse}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "重新填入编辑", en: "Edit in composer", ja: "入力欄に再入力" })}
                hitSlop={6}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  height: 28,
                  paddingHorizontal: 9,
                  borderRadius: radius.chip,
                  borderCurve: "continuous",
                  backgroundColor: colors.fill,
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                <Icon sf="square.and.pencil" md="edit" size={12} color={colors.secondaryLabel} />
                <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                  {pick({ zh: "编辑", en: "Edit", ja: "編集" })}
                </Text>
              </Pressable>
            </>
          ) : null}
        </Animated.View>
      ) : null}
      {item.failed ? (
        <Text style={[type.caption, { color: colors.danger }]}>{pick({ zh: "发送失败 · 轻点重试", en: "Failed to send · Tap to retry", ja: "送信に失敗 · タップで再試行" })}</Text>
      ) : item.pending && !item.accepted ? (
        <Text style={[type.caption, { color: colors.tertiaryLabel }]}>{pick({ zh: "发送中…", en: "Sending…", ja: "送信中…" })}</Text>
      ) : null}
    </View>
  );
});

export const AgentMessage = memo(function AgentMessage({ item, last = false }: { item: Of<"agent">; last?: boolean }) {
  const side = useTimelineSide();
  const composerActions = useTimelineComposerActions();
  const { pick, locale } = useLocale();
  const adapter = useTranscript();
  const presentation = adapter.message(item);
  const sideLabel = pick({ zh: "旁支对话", en: "Side Chat", ja: "サイド会話" });
  const quoteLabel = pick({ zh: "引用到输入框", en: "Quote in reply", ja: "入力欄に引用" });
  // Select a passage to quote into the composer or ask about it beside the conversation.
  const menu = useMemo(() => {
    const items: Array<{ text: string; icon: string; onPress: (payload: { text: string }) => void }> = [];
    if (composerActions) {
      items.push({ text: quoteLabel, icon: "quote.opening", onPress: ({ text }) => composerActions.quote(text) });
    }
    if (side) {
      items.push({ text: sideLabel, icon: "bubble.left.and.text.bubble.right", onPress: ({ text }) => side(text) });
    }
    return items.length > 0 ? items : undefined;
  }, [composerActions, quoteLabel, side, sideLabel]);
  const { text: displayText } = cleanAgentHeartbeatText(item.text);
  const parts = useMemo(() => adapter.turn === "phased" ? transcriptParts(displayText, item.streaming) : undefined,
    [adapter, displayText, item.streaming]);
  const variant = presentation === "commentary" ? "thought" : "chat";
  const hasText = displayText.trim().length > 0;
  if (!hasText && !item.attachments?.length && !item.questions?.length) return null;
  return (
    <View style={[{ gap: 8 }, presentation === "plan" && { borderLeftWidth: 2, borderLeftColor: colors.separator, paddingLeft: 12 }]}>
      {presentation === "plan" ? <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{transcriptCopy(locale).plan}</Text> : null}
      {!hasText && item.questions?.map(q => <Text key={q.id} style={[type.chat, { color: colors.label }]}>{q.title}</Text>)}
      {item.senderSessionId || item.recipientSessionId ? <Text selectable style={[type.caption, { color: colors.secondaryLabel }]}>{item.senderSessionId ?? "Agent"} → {item.recipientSessionId ?? pick({ zh: "当前会话", en: "This session", ja: "このセッション" })}</Text> : null}
      {parts ? parts.map((part, index) => {
        if (part.type === "pending") return <Text key={index} style={[type.subhead, { color: colors.secondaryLabel }]}>{widgetCopy[locale].loading}</Text>;
        if (part.type === "visualization") return <TranscriptWidgetView key={JSON.stringify([item.id, index, part.file])} widget={part} />;
        return <Markdown key={index} text={part.text} streaming={item.streaming && index === parts.length - 1} menu={menu} variant={variant} />;
      }) : hasText ? <Markdown text={displayText} streaming={item.streaming} menu={menu} variant={variant} /> : null}
      {presentation === "plan" && !item.streaming && hasText ? (
        <DocumentQuote text={displayText} source={transcriptCopy(locale).plan} />
      ) : null}
      {item.attachments?.length ? <Attachments blocks={item.attachments} /> : null}
      {item.questions?.length && !item.streaming ? <AsyncQuestions itemId={item.id} questions={item.questions} titlesShown={!hasText} /> : null}
      {last && hasText && !item.streaming ? <ReplyActions itemId={item.id} text={displayText} /> : null}
    </View>
  );
});

/**
 * The questions a message asks without stopping its turn (Codex Desktop): each option sends the answer as a
 * message, as Desktop does. Answered ones (here or on the computer) show what was picked.
 */
function AsyncQuestions({ itemId, questions, titlesShown }: { itemId: string; titlesShown: boolean; questions: NonNullable<Of<"agent">["questions"]> }) {
  const context = useTimelineQuestions();
  const { pick } = useLocale();
  // Scope local answer state to `itemId` so LegendList view recycling never carries state to another message.
  const [state, setState] = useState<{
    itemId: string;
    picked: Record<string, string>;
    busy: string | null;
    error: string | null;
  }>(() => ({ itemId, picked: {}, busy: null, error: null }));
  const picked = state.itemId === itemId ? state.picked : EMPTY_PICKED;
  const busy = state.itemId === itemId ? state.busy : null;
  const error = state.itemId === itemId ? state.error : null;
  if (!context) return null;
  return (
    <View style={{ gap: 12 }}>
      {error ? <Text style={[type.caption, { color: colors.danger }]}>{error}</Text> : null}
      {questions.map((question) => {
        const given = picked[question.id] ?? context.answered.get(question.id);
        const done = given !== undefined;
        if (question.options.length === 0 || (context.pending !== undefined && !done)) return null;
        return (
          <View key={question.id} style={{ gap: 8 }}>
            {!titlesShown && questions.length > 1 ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{question.title}</Text> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {question.options.map((option) => {
                const chosen = given === option;
                return (
                  <Pressable
                    key={option}
                    disabled={done || busy !== null}
                    onPress={() => {
                      const targetId = itemId;
                      haptics.selection();
                      setState((current) => ({
                        itemId: targetId,
                        picked: current.itemId === targetId ? current.picked : {},
                        busy: question.id,
                        error: null,
                      }));
                      void context.answer(question, option).then(() => {
                        setState((current) =>
                          current.itemId === targetId
                            ? { ...current, picked: { ...current.picked, [question.id]: option } }
                            : current,
                        );
                      }).catch(() => {
                        setState((current) =>
                          current.itemId === targetId
                            ? { ...current, error: pick({ zh: "回答未送达，请重试", en: "Answer not delivered. Try again", ja: "回答を送信できませんでした。再試行してください" }) }
                            : current,
                        );
                      }).finally(() => {
                        setState((current) =>
                          current.itemId === targetId && current.busy === question.id
                            ? { ...current, busy: null }
                            : current,
                        );
                      });
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={pick({ zh: `回答：${option}`, en: `Answer: ${option}`, ja: `回答：${option}` })}
                    accessibilityState={{ disabled: done || busy !== null, selected: chosen }}
                    style={({ pressed }) => ({
                      minHeight: 44,
                      justifyContent: "center",
                      paddingHorizontal: 14,
                      borderRadius: 22,
                      borderCurve: "continuous",
                      backgroundColor: chosen ? colors.accentFill : colors.fill,
                      opacity: done && !chosen ? 0.45 : pressed ? 0.6 : 1,
                    })}
                  >
                    <Text style={[type.subhead, { color: chosen ? colors.onAccent : colors.label }]}>{option}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** Under the reply that ends a turn: copy, quote into composer, or fork from here. */
const ReplyActions = memo(function ReplyActions({ itemId, text }: { itemId: string; text: string }) {
  const fork = useTimelineFork();
  const composerActions = useTimelineComposerActions();
  const { pick } = useLocale();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);
  const copied = copiedId === itemId;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginLeft: -7, marginTop: -4 }}>
      <Pressable
        onPress={() => {
          void Clipboard.setStringAsync(text.trim());
          haptics.success();
          setCopiedId(itemId);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            setCopiedId((current) => (current === itemId ? null : current));
          }, 1600);
        }}
        accessibilityRole="button"
        accessibilityLabel={pick({ zh: "复制这条回复", en: "Copy reply", ja: "返信をコピー" })}
        hitSlop={4}
        style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
      >
        <Icon sf={copied ? "checkmark" : "doc.on.doc"} md={copied ? "check" : "content_copy"} size={15} color={copied ? colors.ok : colors.secondaryLabel} />
      </Pressable>
      {composerActions ? (
        <Pressable
          onPress={() => {
            haptics.selection();
            composerActions.quote(text.trim());
          }}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "引用这条回复", en: "Quote reply", ja: "返信を引用" })}
          hitSlop={4}
          style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
        >
          <Icon sf="quote.opening" md="format_quote" size={15} color={colors.secondaryLabel} />
        </Pressable>
      ) : null}
      {fork ? (
        <Pressable
          onPress={() => {
            haptics.selection();
            fork(itemId);
          }}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "从这里分叉", en: "Fork from here", ja: "ここからフォーク" })}
          hitSlop={4}
          style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
        >
          <Icon sf="arrow.triangle.branch" md="fork_right" size={15} color={colors.secondaryLabel} />
        </Pressable>
      ) : null}
    </View>
  );
});

export const Thought = memo(function Thought({ item }: { item: Of<"thought"> }) {
  // Key expansion by `item.id` so LegendList view recycling resets immediately with zero stale frame.
  const [openId, setOpenId] = useState<string | null>(null);
  const open = openId === item.id;
  const { pick } = useLocale();
  const label = item.streaming
    ? pick({ zh: "思考中…", en: "Thinking…", ja: "思考中…" })
    : item.endedTs
      ? pick({ zh: `思考了 ${duration(item.endedTs - item.ts)}`, en: `Thought for ${duration(item.endedTs - item.ts)}`, ja: `思考時間 ${duration(item.endedTs - item.ts)}` })
      : pick({ zh: "思考过程", en: "Thinking", ja: "思考過程" });
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        onPress={() => {
          haptics.selection();
          setOpenId((current) => (current === item.id ? null : item.id));
        }}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        // A tool row's height, so a run of steps keeps one rhythm; the slop keeps the target 44.
        hitSlop={8}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start", minHeight: 28 }}
      >
        {/* One glyph: a spinner while it thinks, the sparkle once it's done; in the tool rows' glyph column, so the run lines up. */}
        <View style={{ width: GLYPH, alignItems: "center" }}>
          {item.streaming ? (
            <ActivityIndicator size="small" color={colors.tertiaryLabel} style={{ transform: [{ scale: 0.75 }], width: 13, height: 13 }} />
          ) : (
            <Icon sf="sparkles" md="auto_awesome" size={14} color={colors.secondaryLabel} />
          )}
        </View>
        <Text style={[type.subhead, { flexShrink: 1, color: colors.secondaryLabel }]}>{label}</Text>
        {item.streaming ? null : (
          <AnimatedChevron open={open} direction="right" size={10} color={colors.tertiaryLabel} />
        )}
      </Pressable>
      {open ? (
        <View style={{ borderLeftWidth: 2, borderLeftColor: colors.separator, paddingLeft: 12, marginLeft: GLYPH / 2 - 1 }}>
          <Markdown text={item.text.trim()} variant="thought" />
        </View>
      ) : null}
    </View>
  );
});

export const PlanCard = memo(function PlanCard({ item, active }: { item: Of<"plan">; active: boolean }) {
  // While the agent waits for the user, the step it is on waits too: no spinner.
  const held = useTimelineWaiting().size > 0;
  const { pick, locale } = useLocale();
  const adapter = useTranscript();
  const title = adapter.planTitle?.(item, locale) ?? item.title;
  const done = item.entries.filter((entry) => entry.status === "completed").length;
  const total = item.entries.length;
  return (
    <View style={{ backgroundColor: colors.inset, borderRadius: radius.card, borderCurve: "continuous", padding: 14, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon sf="checklist" md="checklist" size={15} color={colors.accent} />
        <Text style={[type.subhead, { flex: 1, color: colors.label, fontWeight: "600" }]}>{title ?? pick({ zh: "计划", en: "Plan", ja: "計画" })}</Text>
        {total ? <Text style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
          {done}/{total}
        </Text> : null}
      </View>
      {item.explanation ? <Text selectable style={[type.subhead, { color: colors.secondaryLabel }]}>{item.explanation}</Text> : null}
      {item.markdown ? adapter.turn === "default" ? <Markdown text={item.markdown} /> :
        <TranscriptDocument text={item.markdown} path={item.path} source={item.path || title || transcriptCopy(locale).plan} /> : null}
      {item.path ? <LinkChip block={{ type: "resource_link", uri: item.path, name: pick({ zh: "查看计划文件", en: "View plan file", ja: "計画ファイルを表示" }) }} /> : null}
      {total ? <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.fill, overflow: "hidden" }}>
        <View
          style={{
            width: `${total ? (done / total) * 100 : 0}%`,
            height: 4,
            borderRadius: 2,
            backgroundColor: done === total ? colors.ok : colors.accent,
          }}
        />
      </View> : null}
      <View style={{ gap: 7 }}>
        {item.entries.map((entry, index) => {
          const complete = entry.status === "completed";
          const current = entry.status === "in_progress";
          return (
            <View key={index} style={{ flexDirection: "row", gap: 9, alignItems: "flex-start" }}>
              <View style={{ width: 18, height: 20, alignItems: "center", justifyContent: "center" }}>
                {complete ? (
                  <Icon sf="checkmark.circle.fill" md="check_circle" size={16} color={colors.ok} />
                ) : current && active && held ? (
                  <Icon sf="pause.circle.fill" md="pause_circle" size={16} color={colors.waiting} />
                ) : current && active ? (
                  <ActivityIndicator size="small" color={colors.accent} style={{ transform: [{ scale: 0.75 }] }} />
                ) : (
                  <Icon sf="circle" md="radio_button_unchecked" size={16} color={current ? colors.accent : colors.tertiaryLabel} />
                )}
              </View>
              <Text
                style={[
                  type.subhead,
                  {
                    flex: 1,
                    color: complete ? colors.secondaryLabel : colors.label,
                    fontWeight: current ? "600" : "400",
                  },
                ]}
              >
                {entry.content}
              </Text>
            </View>
          );
        })}
      </View>
    </View>
  );
});

/**
 * A marker in the conversation (compacted, stopped, handed over): a hairline
 * with the words in its middle, so it reads as punctuation, not as another bubble.
 */
function CenterPill({ icon, text, tone }: { icon: React.ReactNode; text: string; tone?: "warn" | "danger" }) {
  const rule = <View style={{ flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.separator }} />;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      {rule}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "80%" }}>
        {icon}
        <Text
          selectable
          style={[
            type.footnote,
            { color: tone === "warn" ? colors.waiting : tone === "danger" ? colors.danger : colors.secondaryLabel, flexShrink: 1, textAlign: "center" },
          ]}
        >
          {text}
        </Text>
      </View>
      {rule}
    </View>
  );
}

export const Notice = memo(function Notice({ item, live = false }: { item: Of<"notice">; live?: boolean }) {
  const { locale } = useLocale();
  // An agent retrying its connection: one line counting up while it tries, a record once it got through.
  const reconnect = reconnectOf(item.title, item.detail);
  if (reconnect)
    return (
      // Reconnecting is a link being made: a spinner and grey words, not amber (that is for the user's turn).
      <CenterPill
        icon={live ? <ActivityIndicator size="small" color={colors.tertiaryLabel} style={{ transform: [{ scale: 0.7 }], width: 12, height: 12 }} /> : <Icon sf="arrow.clockwise" md="refresh" size={13} color={colors.secondaryLabel} />}
        text={reconnectLabel(reconnect, live, locale)}
      />
    );
  return (
    <CenterPill
      tone={item.level === "warning" ? "warn" : undefined}
      icon={
        <Icon
          sf={item.level === "warning" ? "exclamationmark.triangle.fill" : "info.circle"}
          md={item.level === "warning" ? "warning" : "info"}
          size={13}
          color={item.level === "warning" ? colors.waiting : colors.secondaryLabel}
        />
      }
      text={item.detail ? `${item.title} · ${item.detail}` : item.title}
    />
  );
});

export const ErrorCard = memo(function ErrorCard({ item }: { item: Of<"error"> }) {
  const { locale, pick, t } = useLocale();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);
  const copied = copiedId === item.id;
  const details = detailsId === item.id;
  // What kind of failure it was, what to do, and the agent's words one tap away.
  const shown = presentError(item, locale);
  return (
    <View
      style={{
        backgroundColor: colors.dangerSoft,
        borderRadius: radius.card,
        borderCurve: "continuous",
        padding: 14,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
          <Icon sf="exclamationmark.octagon.fill" md="report" size={16} color={colors.danger} />
          <Text style={[type.subhead, { color: colors.danger, fontWeight: "600", flexShrink: 1 }]}>{shown.kind ? shown.title : pick({ zh: "出错了", en: "Something went wrong", ja: "エラーが発生しました" })}</Text>
        </View>
        <Pressable
          onPress={() => {
            void Clipboard.setStringAsync(shown.detail ?? item.message);
            haptics.selection();
            setCopiedId(item.id);
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => {
              setCopiedId((current) => (current === item.id ? null : current));
            }, 1500);
          }}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "复制错误信息", en: "Copy error", ja: "エラーをコピー" })}
          style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
        >
          <Icon sf={copied ? "checkmark" : "doc.on.doc"} md={copied ? "check" : "content_copy"} size={12} color={colors.secondaryLabel} />
          <Text style={[type.caption, { color: colors.secondaryLabel }]}>{copied ? t("common.copied") : t("common.copy")}</Text>
        </Pressable>
      </View>
      {shown.kind ? (
        <>
          {shown.hint ? <Text style={[type.subhead, { color: colors.label, lineHeight: 20 }]}>{shown.hint}</Text> : null}
          <Pressable
            onPress={() => {
              haptics.selection();
              setDetailsId((current) => (current === item.id ? null : item.id));
            }}
            accessibilityRole="button"
            accessibilityState={{ expanded: details }}
            hitSlop={8}
            style={{ alignSelf: "flex-start", minHeight: 28, justifyContent: "center" }}
          >
            <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600" }]}>{details ? pick({ zh: "收起详情", en: "Hide details", ja: "詳細を閉じる" }) : pick({ zh: "查看详情", en: "Details", ja: "詳細を見る" })}</Text>
          </Pressable>
          {details && shown.detail ? (
            <Text selectable style={[type.footnote, { color: colors.secondaryLabel, fontFamily: mono }]}>
              {shown.detail}
            </Text>
          ) : null}
        </>
      ) : (
        <>
          <Text selectable style={[type.subhead, { color: colors.label, lineHeight: 20 }]}>
            {item.message}
          </Text>
          {item.hint ? (
            <Text selectable style={[type.footnote, { color: colors.secondaryLabel }]}>
              {item.hint}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
});

const stopCopy: Partial<Record<Of<"turn-end">["stopReason"], { zh: string; en: string; ja: string }>> = {
  cancelled: { zh: "已停止", en: "Stopped", ja: "停止しました" },
  error: { zh: "这一轮出错结束", en: "This turn ended with an error", ja: "このターンはエラーで終了しました" },
  max_tokens: { zh: "达到输出上限，回复被截断", en: "Output limit reached; reply cut off", ja: "出力上限に達し、返信が途中で切れました" },
  max_turn_requests: { zh: "达到本轮请求次数上限", en: "Request limit for this turn reached", ja: "このターンのリクエスト上限に達しました" },
  unknown: { zh: "本轮已结束，Agent 未提供明确原因", en: "Turn ended; no reason given", ja: "ターン終了（Agent の説明なし）" },
  refusal: { zh: "Agent 拒绝了这个请求", en: "The agent declined this request", ja: "Agent がこのリクエストを拒否しました" },
};

export const TurnEnd = memo(function TurnEnd({ item }: { item: Of<"turn-end"> }) {
  const { pick } = useLocale();
  const copy = stopCopy[item.stopReason];
  if (!copy) return null;
  const text = pick(copy);
  return (
    <CenterPill
      // Only an error is red; a stop, a cut-off or a refusal is news, not something waiting on the user.
      tone={item.stopReason === "error" ? "danger" : undefined}
      icon={<Icon sf="stop.circle" md="stop_circle" size={13} color={item.stopReason === "error" ? colors.danger : colors.secondaryLabel} />}
      text={text}
    />
  );
});

export const DriverChange = memo(function DriverChange({ item }: { item: Of<"driver"> }) {
  const { pick } = useLocale();
  const copy =
    item.driver === "remote"
      ? { sf: "iphone" as const, md: "smartphone" as const, text: pick({ zh: "已在 LinkShell 中接管", en: "Taken over in LinkShell", ja: "LinkShell で引き継ぎました" }) }
      : item.driver === "desktop"
        ? { sf: "laptopcomputer" as const, md: "laptop_mac" as const, text: pick({ zh: "当前由电脑端控制", en: "Controlled on the computer", ja: "コンピュータ側で操作中" }) }
        : { sf: "checkmark.circle" as const, md: "check_circle" as const, text: pick({ zh: "已解除独占 · 可以在这里继续", en: "Released · Continue here", ja: "占有を解除 · ここで続行できます" }) };
  return <CenterPill icon={<Icon sf={copy.sf} md={copy.md} size={13} color={colors.secondaryLabel} />} text={copy.text} />;
});

export function permissionResultDisplay(item: Pick<Of<"permission-result">, "outcome" | "allowed">, locale: Locale) {
  const outcome = permissionOutcomeOf(item);
  if (outcome === "allowed") {
    return {
      outcome,
      label: pickLocaleText(locale, { zh: "已允许", en: "Allowed", ja: "許可済み" }),
      sf: "checkmark.shield.fill" as const,
      md: "verified_user" as const,
    };
  }
  if (outcome === "denied") {
    return {
      outcome,
      label: pickLocaleText(locale, { zh: "已拒绝", en: "Denied", ja: "拒否済み" }),
      sf: "xmark.shield.fill" as const,
      md: "gpp_bad" as const,
    };
  }
  return {
    outcome,
    label: pickLocaleText(locale, { zh: "已关闭（未执行）", en: "Closed (not run)", ja: "終了（未実行）" }),
    sf: "minus.circle" as const,
    md: "do_not_disturb_on" as const,
  };
}

export const PermissionResult = memo(function PermissionResult({ item }: { item: Of<"permission-result"> }) {
  const { locale, pick } = useLocale();
  if (item.asked) {
    // Questions the agent asked: what was answered to each, or that they were skipped.
    return (
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 26 }}>
          <Icon sf="questionmark.bubble.fill" md="help" size={14} color={item.answers ? colors.accent : colors.tertiaryLabel} />
          <Text numberOfLines={2} style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>
            {item.answers ? pick({ zh: "已回答", en: "Answered", ja: "回答済み" }) : `${pick({ zh: "没有回答", en: "Not answered", ja: "未回答" })} · ${item.title}`}
          </Text>
        </View>
        {item.answers?.map((entry) => (
          <Text key={entry.question} style={[type.footnote, { color: colors.secondaryLabel, paddingLeft: 22 }]}>
            {entry.question}{pick({ zh: "：", en: ": ", ja: "：" })}<Text style={{ color: colors.label }}>{entry.answer}</Text>
          </Text>
        ))}
      </View>
    );
  }
  const display = permissionResultDisplay(item, locale);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 26 }}>
      <Icon
        sf={display.sf}
        md={display.md}
        size={14}
        // Allowing, refusing, and unknown closures are neutral records, not success/error badges.
        color={display.outcome === "closed_unknown" ? colors.tertiaryLabel : colors.secondaryLabel}
      />
      <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>
        {display.label} · {item.title}
      </Text>
    </View>
  );
});

export function TimeSeparator({ label }: { label: string }) {
  return (
    <Text style={[type.caption, { color: colors.tertiaryLabel, textAlign: "center", fontWeight: "500" }]}>{label}</Text>
  );
}
