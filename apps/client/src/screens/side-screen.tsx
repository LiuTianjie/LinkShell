import type { SideChat, SideMessage } from "@linkshell/wire";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Platform, Pressable, ScrollView, StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { usePageInsets } from "@/components/adaptive-page";
import { AppMenu } from "@/components/app-menu";
import { RoundButton } from "@/components/composer";
import { COMPOSER_BOTTOM_GAP, COMPOSER_BOTTOM_PADDING, COMPOSER_BUTTON_SIZE } from "@/lib/composer-layout";
import { Text, TextInput } from "@/components/fixed-text";
import { Glass } from "@/components/glass";
import { Icon } from "@/components/icon";
import { Markdown } from "@/components/markdown";
import { QuoteCard } from "@/components/quote-card";
import { SheetHeader } from "@/components/sheet-header";
import { StatusDot } from "@/components/status";
import { LinkBase } from "@/lib/links";
import { AnimatedChevron, fadeEntering, fadeExiting } from "@/lib/motion";
import { splitQuote, takeSideQuote, useSideQuotes, withQuote } from "@/lib/side-quote";
import { useActions, useClient, useSessionSubscription } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { useLocale, type LocalizedTriplet } from "@/lib/locale";
import { pickLocaleText, type Locale } from "@/lib/locale-text";
import { agentLook } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { mono, type, radius } from "@/theme/type";

const NO_SIDES: SideChat[] = [];
const NEW = "new";
/** Closer than this to the end counts as reading the latest: a growing answer is followed. */
const FOLLOW_WITHIN = 48;
/** Questions that make sense in any session, offered before the first one. */
const SUGGESTIONS: LocalizedTriplet[] = [
  { zh: "刚才这一轮做了什么？", en: "What did that turn do?", ja: "今のターンで何をした？" },
  { zh: "到现在改了哪些文件？", en: "Which files changed so far?", ja: "ここまでに変えたファイルは？" },
  { zh: "接下来打算怎么做？", en: "What's the plan next?", ja: "次はどうする予定？" },
];
/** The same, about a passage picked in a reply. */
const QUOTE_SUGGESTIONS: LocalizedTriplet[] = [
  { zh: "解释一下这段", en: "Explain this part", ja: "この部分を説明して" },
  { zh: "为什么这样做？", en: "Why this way?", ja: "なぜこうした？" },
  { zh: "这样做有什么风险？", en: "Any risks here?", ja: "リスクはある？" },
];

/** How the agent answers a side question, in a line. */
function howItAnswers(agent: string, name: string, locale: Locale): string {
  if (agent === "codex") return pickLocaleText(locale, { zh: `${name} 在只读的临时分叉里回答，可以查看文件，不会改动任何东西。`, en: `${name} answers in a read-only temporary fork: it can read files but changes nothing.`, ja: `${name} は読み取り専用の一時フォークで回答します。ファイルは読めますが、何も変更しません。` });
  if (agent === "agy" || agent === "antigravity") return pickLocaleText(locale, { zh: `${name} 在只读沙箱里基于会话上下文回答，可以查看文件，不会改动当前会话。`, en: `${name} answers from the session's context in a read-only sandbox: it can read files but won't change the session.`, ja: `${name} は読み取り専用サンドボックスでセッションの文脈から回答します。ファイルは読めますが、セッションは変更しません。` });
  return pickLocaleText(locale, { zh: `${name} 依据会话到现在为止的内容回答，不使用工具。`, en: `${name} answers from the session so far, without using tools.`, ja: `${name} はここまでのセッション内容から回答し、ツールは使いません。` });
}

/**
 * The session's side conversations (Codex's `/side`, Claude's and Grok's
 * `/btw`): ask about the session without interrupting it or adding to it.
 * They live on the computer while they are open.
 */
export function SideScreen() {
  const { id, side } = useLocalSearchParams<{ id: string; side?: string }>();
  return <SideContent sessionId={id} initialSide={side} />;
}

/**
 * A sheet on a phone; beside the conversation, as a workspace panel, where
 * the screen has room for both (an unfolded iPhone Duo, an iPad).
 */
export function SideContent({ sessionId: id, initialSide: initial, embedded = false, active = true }: { active?: boolean; sessionId: string; initialSide?: string; embedded?: boolean }) {
  useSessionSubscription(id, active);
  const session = useClient((state) => state.sessions[id]);
  const sides = useClient((state) => active ? state.sides[id] ?? NO_SIDES : NO_SIDES);
  const online = useClient((state) => state.status === "online");
  const actions = useActions();
  const { locale, pick } = useLocale();
  const reduced = useReducedMotion();
  const insets = usePageInsets();
  const keyboardHeight = useKeyboardState((state) => state.height);
  // Nothing picked shows the latest one: coming back after closing the sheet
  // mid-answer lands on that conversation. A new one is asked for (NEW).
  const [sideId, setSideId] = useState<string | undefined>(initial);
  const [draft, setDraft] = useState("");
  // A passage picked in a reply goes with the next question.
  const [quote, setQuote] = useState<string>();
  const input = useRef<TextInput>(null);
  const picked = useSideQuotes((state) => active ? state.quotes[id] : undefined);
  const [busy, setBusy] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  const following = useRef(true);
  const scroll = useRef<ScrollView>(null);
  const chips = useRef<ScrollView>(null);
  const look = agentLook(session?.agent ?? "");
  const current = sideId === NEW ? undefined : (sides.find((entry) => entry.sideId === sideId) ?? sides[sides.length - 1]);

  // What the computer has open, on arrival and after every reconnect.
  useEffect(() => {
    if (active && online) void actions.loadSides(id).catch(() => {});
  }, [active, online, actions, id]);
  // Picked in a reply (this sheet just opened for it, or the panel was already open): a new conversation about it.
  useEffect(() => {
    if (picked === undefined) return;
    setQuote(takeSideQuote(id));
    setSideId(NEW);
    const timer = setTimeout(() => input.current?.focus(), 350);
    return () => clearTimeout(timer);
  }, [picked, id]);
  // A new conversation joins the chips at the end: keep it in view, once it is laid out.
  const chipCount = useRef(0);
  const chipsGrew = () => {
    if (sides.length > chipCount.current) chips.current?.scrollToEnd({ animated: true });
    chipCount.current = sides.length;
  };
  // Another conversation opens at its end.
  useEffect(() => {
    following.current = true;
    setAtEnd(true);
    const timer = setTimeout(() => scroll.current?.scrollToEnd({ animated: false }), 0);
    return () => clearTimeout(timer);
  }, [current?.sideId]);

  const onScroll = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
    const near = contentSize.height - contentOffset.y - layoutMeasurement.height < FOLLOW_WITHIN;
    following.current = near;
    if (near !== atEnd) setAtEnd(near);
  };
  const toEnd = () => {
    following.current = true;
    setAtEnd(true);
    scroll.current?.scrollToEnd({ animated: true });
  };

  const ask = async (text: string, fromDraft: boolean) => {
    const question = text.trim();
    if (!question || busy) return;
    setBusy(true);
    try {
      const asked = await actions.askSide(id, withQuote(quote, question), current?.sideId);
      setSideId(asked.sideId);
      setQuote(undefined);
      if (fromDraft) setDraft("");
      following.current = true;
      haptics.selection();
    } catch (error) {
      haptics.error();
      Alert.alert(pick({ zh: "没能提问", en: "Couldn't ask", ja: "質問できませんでした" }), error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    if (!current) return;
    const closing = current.sideId;
    Alert.alert(pick({ zh: "结束这个旁支？", en: "End this side chat?", ja: "このサイド会話を終了しますか？" }), pick({ zh: "旁支对话只在电脑的内存里，结束后这些问答就没有了。", en: "Side chats live only in the computer's memory. Ending this one discards its questions and answers.", ja: "サイド会話はコンピュータのメモリ上にだけあります。終了するとこの質問と回答は消えます。" }), [
      { text: pick({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
      {
        text: pick({ zh: "结束", en: "End", ja: "終了" }),
        style: "destructive",
        onPress: () => {
          haptics.selection();
          setSideId(undefined);
          void actions.closeSide(id, closing).catch((error: unknown) => Alert.alert(pick({ zh: "没能结束", en: "Couldn't end it", ja: "終了できませんでした" }), error instanceof Error ? error.message : String(error)));
        },
      },
    ]);
  };

  const running = !!current?.running;
  return (
    <>
      {embedded ? null : <SheetHeader title={pick({ zh: "旁支对话", en: "Side Chat", ja: "サイド会話" })} actions={[{ key: "close", label: pick({ zh: "结束这个旁支", en: "End side chat", ja: "サイド会話を終了" }), icon: { sf: "xmark.bin", md: "delete" }, onPress: close, disabled: !current }]} />}
      <KeyboardAvoidingView behavior="padding" automaticOffset style={{ flex: 1 }}>
        {/* Avoid double-layered tabs when embedded inside SessionTools: use a single compact dropdown picker instead of a second horizontal tab strip. */}
        {sides.length > 0 ? (
          embedded ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.fill }}>
              <AppMenu
                title={pick({ zh: "切换旁支对话", en: "Switch side chat", ja: "サイド会話を切り替え" })}
                shouldOpenOnLongPress={false}
                onOpenMenu={() => haptics.selection()}
                actions={[
                  {
                    id: NEW,
                    title: pick({ zh: "新的旁支对话", en: "New side chat", ja: "新しいサイド会話" }),
                    image: "plus",
                    state: !current ? "on" : "off",
                  },
                  ...sides.map((entry, index) => ({
                    id: entry.sideId,
                    title: chipLabel(entry.messages[0]?.text) || pick({ zh: `旁支 ${index + 1}`, en: `Side ${index + 1}`, ja: `サイド ${index + 1}` }),
                    state: entry.sideId === current?.sideId ? ("on" as const) : ("off" as const),
                  })),
                ]}
                onPressAction={({ nativeEvent }) => setSideId(nativeEvent.event)}
              >
                <View
                  accessibilityRole="button"
                  accessibilityLabel={pick({ zh: "切换旁支对话", en: "Switch side chat", ja: "サイド会話を切り替え" })}
                  style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, paddingHorizontal: 12, borderRadius: 16, borderCurve: "continuous", backgroundColor: colors.fill }}
                >
                  {current?.running ? <StatusDot /> : null}
                  <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: colors.label, fontWeight: "600" }]}>
                    {current
                      ? chipLabel(current.messages[0]?.text) || pick({ zh: "旁支对话", en: "Side Chat", ja: "サイド会話" })
                      : pick({ zh: "新的旁支对话", en: "New side chat", ja: "新しいサイド会話" })}
                  </Text>
                  <Text style={[type.caption2, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
                    ({sides.length})
                  </Text>
                  <Icon sf="chevron.up.chevron.down" md="unfold_more" size={11} weight="semibold" color={colors.quaternaryLabel} />
                </View>
              </AppMenu>
              <Pressable
                onPress={() => { haptics.selection(); setSideId(NEW); }}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "新的旁支", en: "New side chat", ja: "新しいサイド会話" })}
                hitSlop={6}
                style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, backgroundColor: pressed ? colors.fill : "transparent", alignItems: "center", justifyContent: "center" })}
              >
                <Icon sf="plus" md="add" size={16} color={colors.secondaryLabel} />
              </Pressable>
              <Pressable onPress={close} disabled={!current} accessibilityRole="button" accessibilityLabel={pick({ zh: "结束这个旁支", en: "End side chat", ja: "サイド会話を終了" })} accessibilityState={{ disabled: !current }} hitSlop={6} style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, backgroundColor: pressed ? colors.fill : "transparent", alignItems: "center", justifyContent: "center", opacity: !current ? 0.35 : 1 })}>
                <Icon sf="xmark.bin" md="delete" size={16} color={colors.secondaryLabel} />
              </Pressable>
            </View>
          ) : (
            // Standalone sheet: no parent tab bar, so single-layer chips are crisp and fast.
            <View style={{ flexDirection: "row", alignItems: "center", paddingTop: Platform.OS === "android" ? 14 : 4, paddingBottom: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 16 }}>
                <SideChip label={pick({ zh: "＋ 新的", en: "+ New", ja: "＋ 新規" })} accessibilityLabel={pick({ zh: "新的旁支", en: "New side chat", ja: "新しいサイド会話" })} picked={!current} onPress={() => setSideId(NEW)} />
                <View style={{ width: 1, height: 18, backgroundColor: colors.separator }} />
              </View>
              <ScrollView ref={chips} horizontal showsHorizontalScrollIndicator={false} onContentSizeChange={chipsGrew} style={{ flex: 1 }} contentContainerStyle={{ gap: 8, paddingLeft: 8, paddingRight: 16 }}>
                {sides.map((entry, index) => (
                  <SideChip
                    key={entry.sideId}
                    label={chipLabel(entry.messages[0]?.text) || pick({ zh: `旁支 ${index + 1}`, en: `Side ${index + 1}`, ja: `サイド ${index + 1}` })}
                    picked={entry.sideId === current?.sideId}
                    running={entry.running}
                    onPress={() => setSideId(entry.sideId)}
                  />
                ))}
              </ScrollView>
            </View>
          )
        ) : null}
        <View style={{ flex: 1 }}>
          <LinkBase value={session?.cwd ?? ""}>
            <ScrollView
              ref={scroll}
              style={{ flex: 1 }}
              contentContainerStyle={{ flexGrow: 1, padding: 16, paddingTop: sides.length > 0 ? 6 : Platform.OS === "android" ? 24 : 16, gap: 14 }}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              scrollEventThrottle={32}
              onScroll={onScroll}
              onContentSizeChange={() => {
                if (following.current) scroll.current?.scrollToEnd({ animated: true });
              }}
            >
              {!current ? (
                <Intro centered={embedded} agentName={look.name} how={howItAnswers(session?.agent ?? "", look.name, locale)} quoting={!!quote} disabled={!online || busy} onAsk={(question) => void ask(question, false)} />
              ) : (
                current.messages.map((message, index) => (
                  <SideMessageView key={message.id} message={message} answering={current.running && index === current.messages.length - 1} />
                ))
              )}
            </ScrollView>
          </LinkBase>
          {!atEnd && current ? (
            <Animated.View entering={fadeEntering(reduced)} exiting={fadeExiting(reduced)} pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: 8, alignItems: "center" }}>
              <Pressable onPress={toEnd} accessibilityRole="button" accessibilityLabel={pick({ zh: "回到最新", en: "Jump to latest", ja: "最新へ移動" })} hitSlop={8}>
                <Glass interactive style={{ width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" }}>
                  <Icon sf="arrow.down" md="arrow_downward" size={16} color={colors.label} weight="semibold" />
                </Glass>
              </Pressable>
            </Animated.View>
          ) : null}
        </View>
        {/* The keyboard covers the home indicator; a hardware keyboard (no height) does not. A panel stops above the screen's edge; its send button lines up with the conversation's. */}
        <View style={{ paddingHorizontal: embedded ? 10 : 12, paddingTop: 8, paddingBottom: embedded ? COMPOSER_BOTTOM_GAP : keyboardHeight > insets.bottom ? 8 : Math.max(insets.bottom, 8) + 4, gap: 6 }}>
          {!online ? <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 8 }]}>{pick({ zh: "电脑离线，连上后才能提问。", en: "The computer is offline. You can ask once it reconnects.", ja: "コンピュータがオフラインです。接続後に質問できます。" })}</Text> : null}
          <InputSurface embedded={embedded}>
          {quote ? (
            <View style={{ paddingHorizontal: 4, paddingTop: 2, paddingBottom: 4 }}>
              <QuoteCard text={quote} variant="composer" maxLines={3} onRemove={() => setQuote(undefined)} />
            </View>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 6 }}>
            <TextInput
              ref={input}
              accessibilityLabel={pick({ zh: "旁支问题", en: "Side question", ja: "サイドの質問" })}
              value={draft}
              onChangeText={setDraft}
              multiline
              maxLength={20_000}
              editable={online}
              placeholder={quote ? pick({ zh: "问问这段…", en: "Ask about this…", ja: "この部分について質問…" }) : current ? pick({ zh: "接着问…", en: "Follow up…", ja: "続けて質問…" }) : pick({ zh: `问 ${look.name}…`, en: `Ask ${look.name}…`, ja: `${look.name} に質問…` })}
              placeholderTextColor={colors.placeholder as string}
              selectionColor={colors.accent}
              submitBehavior="newline"
              style={[type.callout, { flex: 1, minWidth: 0, minHeight: 44, maxHeight: 160, paddingHorizontal: 10, paddingTop: 11, paddingBottom: 9, color: colors.label }]}
            />
            {/* In the pane the button sits where the conversation's send button does: centred on the last line. */}
            <View style={embedded ? { marginBottom: (44 - COMPOSER_BUTTON_SIZE) / 2 } : undefined}>
            {running && current ? (
              <RoundButton label={pick({ zh: "停止回答", en: "Stop answering", ja: "回答を停止" })} tone="stop" onPress={() => void actions.cancelSide(id, current.sideId).catch(() => {})} />
            ) : (
              <RoundButton label={current ? pick({ zh: "接着问", en: "Follow up", ja: "続けて質問" }) : pick({ zh: "提问", en: "Ask", ja: "質問" })} tone="send" busy={busy} disabled={!online || !draft.trim()} onPress={() => void ask(draft, true)} />
            )}
            </View>
          </View>
          </InputSurface>
        </View>
      </KeyboardAvoidingView>
    </>
  );
}

/**
 * The question field. Beside the conversation it is the composer's glass panel with the same
 * padding, so the two fields end on one line; in the sheet it stays the sheet's card.
 */
function InputSurface({ embedded, children }: { embedded: boolean; children: React.ReactNode }) {
  if (embedded) return <Glass style={{ borderRadius: radius.panel, paddingTop: 4, paddingBottom: COMPOSER_BOTTOM_PADDING, paddingHorizontal: 8 }}>{children}</Glass>;
  return <View style={{ padding: 6, paddingLeft: 4, borderRadius: radius.panel, borderCurve: "continuous", backgroundColor: colors.sheetCard }}>{children}</View>;
}

/**
 * Before the first question: what a side conversation is, and a few to start with. In the sheet
 * it rests on the field; in a pane as tall as the screen it is centred, as the conversation's own intro is.
 */
function Intro({ agentName, how, quoting, disabled, centered, onAsk }: { agentName: string; how: string; quoting: boolean; disabled: boolean; centered: boolean; onAsk: (question: string) => void }) {
  const { pick } = useLocale();
  const align = centered ? ({ textAlign: "center" } as const) : null;
  return (
    <View style={centered ? { flex: 1, justifyContent: "center", alignItems: "center", gap: 14, paddingHorizontal: 12 } : { flex: 1, justifyContent: "flex-end", gap: 14, paddingBottom: 4 }}>
      {centered ? <Icon sf="bubble.left.and.text.bubble.right" md="forum" size={30} color={colors.secondaryLabel} /> : null}
      <View style={[{ gap: 4 }, centered ? { alignItems: "center", maxWidth: 340 } : null]}>
        <Text style={[type.headline, { color: colors.label }, align]}>{quoting ? pick({ zh: `问 ${agentName} 这一段，不打断会话`, en: `Ask ${agentName} about this, without interrupting`, ja: `この部分を ${agentName} に質問（セッションは中断しません）` }) : pick({ zh: `问 ${agentName} 一句，不打断会话`, en: `Ask ${agentName} something, without interrupting`, ja: `${agentName} に質問（セッションは中断しません）` })}</Text>
        <Text style={[type.subhead, { color: colors.secondaryLabel }, align]}>{pick({ zh: "问答不进入会话。", en: "Side chats stay out of the session. ", ja: "質問と回答はセッションに入りません。" })}{how}</Text>
      </View>
      {/* Wrapped side by side: a short question needn't take a line of its own. */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: centered ? "center" : "flex-start" }}>
        {(quoting ? QUOTE_SUGGESTIONS : SUGGESTIONS).map((copy) => pick(copy)).map((question) => (
          <Pressable
            key={question}
            onPress={() => { haptics.selection(); onAsk(question); }}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: `问：${question}`, en: `Ask: ${question}`, ja: `質問：${question}` })}
            accessibilityState={{ disabled }}
            style={({ pressed }) => ({ paddingHorizontal: 14, paddingVertical: 9, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.fill, opacity: disabled ? 0.45 : pressed ? 0.6 : 1 })}
          >
            <Text style={[type.subhead, { color: colors.label }]}>{question}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** A chip is named by what was asked, not by the passage it quotes. */
function chipLabel(text: string | undefined): string {
  if (!text) return "";
  const { quote, question } = splitQuote(text);
  return question || quote || "";
}

function SideChip({ label, accessibilityLabel, picked, running, onPress }: { label: string; accessibilityLabel?: string; picked: boolean; running?: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={() => { haptics.selection(); onPress(); }}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: picked, busy: running }}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, backgroundColor: picked ? colors.accentSoft : colors.fill }}
    >
      {running ? <StatusDot /> : null}
      <Text numberOfLines={1} style={[type.footnote, { color: picked ? colors.accent : colors.label, fontWeight: "600", maxWidth: 160 }]}>{label}</Text>
    </Pressable>
  );
}

/**
 * What the agent did on the way to an answer, in one line: the step it is on
 * while it answers, how many it took after. Every step is a tap away.
 */
function SideActivity({ lines, live }: { lines: string[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const { pick } = useLocale();
  const summary = live ? lines[lines.length - 1]! : pick({ zh: `执行了 ${lines.length} 步`, en: lines.length === 1 ? "Took 1 step" : `Took ${lines.length} steps`, ja: `${lines.length} ステップ実行` });
  return (
    <View style={{ gap: 4 }}>
      <Pressable
        onPress={() => { haptics.selection(); setOpen((value) => !value); }}
        accessibilityRole="button"
        accessibilityLabel={open ? pick({ zh: "收起步骤", en: "Hide steps", ja: "ステップを閉じる" }) : pick({ zh: `${summary}，展开全部步骤`, en: `${summary}, show all steps`, ja: `${summary}、すべてのステップを表示` })}
        accessibilityState={{ expanded: open }}
        hitSlop={6}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start", maxWidth: "100%" }}
      >
        {live ? <StatusDot /> : null}
        <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: colors.secondaryLabel }]}>{summary}</Text>
        <AnimatedChevron open={open} size={11} color={colors.tertiaryLabel} />
      </Pressable>
      {open ? (
        <View style={{ gap: 3, paddingLeft: 2, borderLeftWidth: 2, borderLeftColor: colors.fill, marginLeft: 2 }}>
          {lines.map((line, index) => (
            <Text key={index} numberOfLines={2} style={[type.caption, { fontFamily: mono, color: colors.secondaryLabel, paddingLeft: 8 }]}>{line}</Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function SideMessageView({ message, answering }: { message: SideMessage; answering: boolean }) {
  const { pick } = useLocale();
  if (message.role === "user") {
    const { quote, question } = splitQuote(message.text);
    return (
      <View
        style={{
          alignSelf: "flex-end",
          maxWidth: "88%",
          gap: 7,
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: radius.card,
          borderBottomRightRadius: radius.chip,
          borderCurve: "continuous",
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.separator,
          backgroundColor: colors.userBubble,
        }}
      >
        {quote ? <QuoteCard text={quote} variant="bubble" maxLines={4} animated={false} /> : null}
        {question ? <Text selectable style={[type.body, { color: colors.label, textAlign: "left" }]}>{question}</Text> : null}
      </View>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      {message.activity?.length ? <SideActivity lines={message.activity} live={answering} /> : null}
      {message.text ? <Markdown text={message.text} streaming={answering} /> : null}
      {answering && !message.text && !message.activity?.length ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ActivityIndicator size="small" color={colors.secondaryLabel} />
          <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "正在回答…", en: "Answering…", ja: "回答中…" })}</Text>
        </View>
      ) : null}
      {message.error ? <Text style={[type.footnote, { color: message.error === "已停止" ? colors.secondaryLabel : colors.danger }]}>{message.error === "已停止" ? pick({ zh: "已停止", en: "Stopped", ja: "停止しました" }) : message.error}</Text> : null}
    </View>
  );
}
