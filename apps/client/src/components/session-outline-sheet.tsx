import {
  cleanAgentHeartbeatText,
  inboxLabel,
  permissionOutcomeOf,
  questionReplies,
  transcriptAdapter,
  transcriptCopy,
  userEventLabel,
  userMessageView,
  type Locale,
  type PermissionOutcome,
  type TimelineItem,
} from "@linkshell/client-core";
import { memo, useCallback, useDeferredValue, useMemo, useState } from "react";
import { FlatList, Modal, Platform, Pressable, StyleSheet, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOverlapInsets } from "@/lib/use-overlap-insets";
import { extractSessionOutline, type OutlineCategory, type SessionOutlineEntry } from "@/lib/coding-ux";
import { haptics } from "@/lib/haptics";
import { pickLocaleText, useLocale } from "@/lib/locale";
import { useAppWindowDimensions } from "@/lib/window-dimensions";
import { colors } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";
import { AgentTile } from "./agent-tile";
import { Text } from "./fixed-text";
import { Glass } from "./glass";
import { Icon, type IconProps } from "./icon";
import { FilterChips } from "./list-controls";
import { PageSearch } from "./page-header";
import { PressableFeedback } from "./pressable-feedback";
import { EmptyState } from "./state-views";
import { permissionResultDisplay } from "./timeline/items";

interface SessionOutlineSheetProps {
  visible: boolean;
  items: readonly TimelineItem[];
  onClose: () => void;
  agent?: string;
  onSelectItem: (id: string) => void;
}

type Glyph = Pick<IconProps, "sf" | "md">;

// The conversation's own marks, in outline: who spoke or what happened, never a colour of its own.
const PERSON: Glyph = { sf: "person", md: "person" };
const MESSAGE: Glyph = { sf: "bubble.left", md: "chat_bubble" };
const QUESTION: Glyph = { sf: "questionmark.bubble", md: "help" };
const DOCUMENT: Glyph = { sf: "doc.text", md: "description" };
const FAILED_STEP: Glyph = { sf: "exclamationmark.circle", md: "error_outline" };
const SESSION_ERROR: Glyph = { sf: "exclamationmark.octagon", md: "report" };
const APPROVAL: Record<PermissionOutcome, Glyph> = {
  allowed: { sf: "checkmark.shield", md: "verified_user" },
  denied: { sf: "xmark.shield", md: "gpp_bad" },
  closed_unknown: { sf: "minus.circle", md: "do_not_disturb_on" },
};

const TEXT_EDGE = listLayout.icon + listLayout.gap;
/** The width of the app's form sheets on an iPad, and the narrowest window that leaves a margin round one. */
const PANEL_WIDTH = 580;
const PANEL_MIN_WINDOW = 640;

const EMPTY_OUTLINE: SessionOutlineEntry[] = [];
const EMPTY_ITEMS: TimelineItem[] = [];

/**
 * An item as the conversation shows it, before the shared extractor flattens it to a line: a
 * person's words without the envelope an agent's client wrapped round them, an agent's without
 * its heartbeat trailer, an approval by its outcome in the app's language. The search then
 * matches what is on screen, not the envelope.
 */
function readable(item: TimelineItem, locale: Locale): TimelineItem {
  if (item.kind === "user") {
    const mail = item.agentMessages?.[0];
    if (mail) return { ...item, blocks: [{ type: "text", text: `${inboxLabel(mail)}：${mail.summary || mail.body}` }] };
    const view = userMessageView(item.blocks);
    const replies = questionReplies(view.text);
    const skipped = pickLocaleText(locale, { zh: "已跳过", en: "Skipped", ja: "スキップ" });
    const words = view.event
      ? userEventLabel(view.event)
      : view.shell?.command
        ? `! ${view.shell.command}`
        : replies
          ? replies.map((reply) => reply.answer || skipped).join(" · ")
          : view.text || view.output || "";
    const attached = item.blocks.some((block) => block.type === "image")
      ? pickLocaleText(locale, { zh: "图片", en: "Image", ja: "画像" })
      : pickLocaleText(locale, { zh: "附件", en: "Attachment", ja: "添付ファイル" });
    return { ...item, blocks: [{ type: "text", text: words.trim() || attached }] };
  }
  if (item.kind === "agent") {
    const text = cleanAgentHeartbeatText(item.text).text;
    return text === item.text ? item : { ...item, text };
  }
  if (item.kind === "permission-result" && !item.optionName) {
    const outcome = item.asked
      ? item.answers
        ? pickLocaleText(locale, { zh: "已回答", en: "Answered", ja: "回答済み" })
        : pickLocaleText(locale, { zh: "没有回答", en: "Not answered", ja: "未回答" })
      : permissionResultDisplay(item, locale).label;
    return { ...item, optionName: outcome };
  }
  return item;
}

function glyphOf(entry: SessionOutlineEntry, item: TimelineItem | undefined): Glyph | "agent" {
  switch (entry.category) {
    case "prompts":
      return item?.kind === "user" && item.agentMessages?.length ? MESSAGE : PERSON;
    case "agent":
      return "agent";
    case "approvals":
      if (item?.kind !== "permission-result") return APPROVAL.allowed;
      return item.asked ? QUESTION : APPROVAL[permissionOutcomeOf(item)];
    case "errors":
      return item?.kind === "error" ? SESSION_ERROR : FAILED_STEP;
    case "documents":
      return DOCUMENT;
  }
}

const OutlineRow = memo(function OutlineRow({
  entry,
  item,
  agent,
  hint,
  onPress,
}: {
  entry: SessionOutlineEntry;
  item: TimelineItem | undefined;
  agent?: string;
  hint: string;
  onPress: (id: string) => void;
}) {
  const glyph = glyphOf(entry, item);
  return (
    <PressableFeedback
      onPress={() => onPress(entry.id)}
      accessibilityRole="button"
      accessibilityLabel={entry.subtitle ? `${entry.title}, ${entry.subtitle}` : entry.title}
      accessibilityHint={hint}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: listLayout.gap, paddingVertical: 12 }}
    >
      {/* As tall as the title's first line, so the mark sits on it however long the title runs. */}
      <View style={{ width: listLayout.icon, height: type.subhead.lineHeight, alignItems: "center", justifyContent: "center" }}>
        {glyph === "agent" ? (
          agent ? <AgentTile agent={agent} size={20} /> : <Icon {...MESSAGE} size={18} color={colors.secondaryLabel} />
        ) : (
          // Only an error of the session itself is red; a step that failed is a neutral record.
          <Icon {...glyph} size={18} color={glyph === SESSION_ERROR ? colors.danger : colors.secondaryLabel} />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        {/* What the person asked heads its turn. */}
        <Text numberOfLines={2} style={[type.subhead, { color: colors.label, fontWeight: entry.category === "prompts" ? "600" : "400" }]}>
          {entry.title}
        </Text>
        {entry.subtitle ? (
          <Text numberOfLines={1} ellipsizeMode={entry.subtitle.includes("/") ? "middle" : "tail"} style={[type.footnote, { color: colors.secondaryLabel }]}>
            {entry.subtitle}
          </Text>
        ) : null}
      </View>
    </PressableFeedback>
  );
});

function Separator() {
  return <View style={{ height: StyleSheet.hairlineWidth, marginLeft: TEXT_EDGE, backgroundColor: colors.fill }} />;
}

export const SessionOutlineSheet = memo(
  function SessionOutlineSheet({ visible, items: rawItems, agent, onClose, onSelectItem }: SessionOutlineSheetProps) {
    const { t, locale, pick } = useLocale();
    const insets = useSafeAreaInsets();
    const side = useOverlapInsets();
    const { width } = useAppWindowDimensions();
    const [filter, setFilter] = useState<OutlineCategory>("all");
    const [query, setQuery] = useState("");
    const items = useDeferredValue(rawItems);
    const search = useDeferredValue(query);

    // A wide iPad window shows it as the app's form sheets are there: a centred panel. React
    // Native's own sheet can't take their corner. Decided while closed: a presented modal can't
    // change how it is presented.
    const wide = Platform.OS === "ios" && Platform.isPad && width >= PANEL_MIN_WINDOW;
    const [panel, setPanel] = useState(wide);
    if (!visible && panel !== wide) setPanel(wide);

    // Items are replaced only when they change, so each is read once.
    const cache = useMemo(() => new WeakMap<TimelineItem, TimelineItem>(), [locale]); // eslint-disable-line react-hooks/exhaustive-deps -- a new language reads every item again.
    const shown = useMemo(() => {
      if (!visible) return EMPTY_ITEMS;
      return items.map((item) => {
        let read = cache.get(item);
        if (!read) cache.set(item, (read = readable(item, locale)));
        return read;
      });
    }, [visible, items, cache, locale]);
    const entries = useMemo(
      () => (visible ? extractSessionOutline(shown, filter, search, agent, locale) : EMPTY_OUTLINE),
      [visible, shown, filter, search, agent, locale],
    );

    const chips = useMemo(
      () => [
        { key: "all" as const, label: t("session.outlineAll") },
        { key: "prompts" as const, label: t("session.outlinePrompts") },
        { key: "approvals" as const, label: t("session.outlineApprovals") },
        { key: "errors" as const, label: t("session.outlineErrors") },
        ...(transcriptAdapter(agent).turn !== "default" ? [{ key: "documents" as const, label: transcriptCopy(locale).documents }] : []),
      ],
      [t, agent, locale],
    );

    const close = useCallback(() => {
      haptics.selection();
      onClose();
    }, [onClose]);
    const select = useCallback(
      (id: string) => {
        haptics.selection();
        onSelectItem(id);
        onClose();
      },
      [onSelectItem, onClose],
    );
    const hint = pick({ zh: "跳到会话里的这一条", en: "Jumps to it in the conversation", ja: "会話内のこの項目へ移動" });
    const renderItem = useCallback(
      ({ item }: { item: SessionOutlineEntry }) => <OutlineRow entry={item} item={items[item.timelineIndex]} agent={agent} hint={hint} onPress={select} />,
      [items, agent, hint, select],
    );

    const closeLabel = t("common.close");
    // The header the native sheets have: iOS centres the title beside a leading glass button,
    // Android starts the title after the close button (see SheetHeader).
    const header = Platform.OS === "ios" ? (
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: listLayout.inset, paddingTop: 10, paddingBottom: 6 }}>
        <Pressable onPress={close} accessibilityRole="button" accessibilityLabel={closeLabel}>
          <Glass interactive style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" }}>
            <Icon sf="xmark" md="close" size={17} color={colors.label} />
          </Glass>
        </Pressable>
        <Text accessibilityRole="header" numberOfLines={1} style={[type.headline, { flex: 1, minWidth: 0, textAlign: "center", color: colors.label }]}>
          {t("session.outline")}
        </Text>
        {/* Balances the button, so the title is centred on the sheet. */}
        <View style={{ width: 44 }} />
      </View>
    ) : (
      <View style={{ minHeight: 52, flexDirection: "row", alignItems: "center", columnGap: 8, paddingHorizontal: 4 }}>
        <Pressable onPress={close} accessibilityRole="button" accessibilityLabel={closeLabel} style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}>
          <Icon sf="xmark" md="close" size={21} color={colors.label} />
        </Pressable>
        <Text accessibilityRole="header" numberOfLines={1} style={[type.headline, { flex: 1, minWidth: 0, color: colors.label }]}>
          {t("session.outline")}
        </Text>
      </View>
    );

    const body = (
      <>
        {header}
        <View style={{ paddingHorizontal: listLayout.inset, gap: 12, paddingBottom: 8 }}>
          <PageSearch value={query} onChangeText={setQuery} placeholder={t("session.searchPlaceholder")} />
          <FilterChips chips={chips} selected={filter} onSelect={setFilter} bleed={listLayout.inset} />
        </View>
        <FlatList
          data={entries}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          ItemSeparatorComponent={Separator}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={{ flexGrow: 1, paddingHorizontal: listLayout.inset, paddingBottom: (panel ? 0 : Math.max(insets.bottom, 20)) + 12 }}
          ListEmptyComponent={
            <View style={{ flex: 1, justifyContent: "center" }}>
              <EmptyState icon={{ sf: "doc.text.magnifyingglass", md: "manage_search" }} title={t("session.noMatches")} />
            </View>
          }
        />
      </>
    );

    return (
      <Modal
        visible={visible}
        transparent={panel}
        animationType={panel ? "fade" : "slide"}
        presentationStyle={panel ? "overFullScreen" : "pageSheet"}
        // Pulled down like the app's other sheets, instead of resisting and then closing.
        allowSwipeDismissal
        supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
        onRequestClose={onClose}
      >
        {panel ? (
          <KeyboardAvoidingView
            behavior="padding"
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.scrim,
              paddingTop: insets.top + 24,
              paddingBottom: insets.bottom + 24,
              paddingLeft: insets.left + 24,
              paddingRight: insets.right + 24,
            }}
          >
            <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityRole="button" accessibilityLabel={closeLabel} />
            <View
              accessibilityViewIsModal
              style={{ flex: 1, width: "100%", maxWidth: PANEL_WIDTH, maxHeight: 720, borderRadius: radius.panel, borderCurve: "continuous", overflow: "hidden", backgroundColor: colors.sheet }}
            >
              {body}
            </View>
          </KeyboardAvoidingView>
        ) : (
          <KeyboardAvoidingView
            behavior="padding"
            style={{
              flex: 1,
              backgroundColor: colors.sheet,
              // Android's modal covers the screen; an iOS sheet starts below the status bar.
              paddingTop: Platform.OS === "android" ? insets.top : 0,
              paddingLeft: side.left,
              paddingRight: side.right,
            }}
          >
            {side.probe}
            {body}
          </KeyboardAvoidingView>
        )}
      </Modal>
    );
  },
  // While hidden, ignore streaming `items` updates completely so `extractSessionOutline` never runs in the background.
  (prev, next) =>
    prev.visible === next.visible &&
    (!next.visible ||
      (prev.items === next.items && prev.onClose === next.onClose && prev.agent === next.agent && prev.onSelectItem === next.onSelectItem)),
);
