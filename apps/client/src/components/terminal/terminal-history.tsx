import { LegendList } from "@legendapp/list/react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Pressable, StyleSheet, View } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { TimelineSession } from "@/components/timeline/context";
import { Timeline } from "@/components/timeline/timeline";
import { useActions, useClient, useConnection, useSessionSubscription } from "@/lib/client";
import { describeActionError, useLocale } from "@/lib/locale";
import { cleanTerminalOutputForAgent } from "@/lib/terminal-paste";
import { readTerminalWindow } from "@/lib/terminal-replay";
import { deriveSessionItemsCached, type SessionDerivedCache } from "@/lib/timeline-rows";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

interface Props {
  terminalId: string;
  sessionId?: string;
  throughFrame: number;
  recent: string;
  onClose: () => void;
}

export function TerminalHistory({ sessionId, onClose, ...recording }: Props) {
  const { pick, t } = useLocale();
  const [chat, setChat] = useState(false);
  const [visited, setVisited] = useState(false);
  useEffect(() => {
    const listener = BackHandler.addEventListener("hardwareBackPress", () => { onClose(); return true; });
    return () => listener.remove();
  }, [onClose]);
  const tab = (title: string, isChat: boolean) => (
    <Pressable accessibilityRole="tab" accessibilityState={{ selected: isChat === chat }}
      onPress={() => { if (isChat) setVisited(true); setChat(isChat); }}
      style={[styles.tab, { backgroundColor: isChat === chat ? colors.fill : "transparent" }]}>
      <Text style={[type.subhead, { fontWeight: "600", color: isChat === chat ? colors.label : colors.secondaryLabel }]}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]} accessibilityViewIsModal>
      <View style={styles.bar}>
        {tab(pick({ zh: "终端记录", en: "Output", ja: "端末ログ" }), false)}
        {sessionId && tab(pick({ zh: "会话消息", en: "Chat", ja: "会話" }), true)}
        <View style={{ flex: 1 }} />
        <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={t("common.close")} style={{ padding: 12 }}>
          <Icon sf="xmark" md="close" size={18} />
        </Pressable>
      </View>
      <View style={{ flex: 1 }}>
        <View style={chat ? styles.hidden : styles.pane} pointerEvents={chat ? "none" : "auto"} accessibilityElementsHidden={chat} importantForAccessibility={chat ? "no-hide-descendants" : "auto"}>
          <OutputHistory {...recording} />
        </View>
        {sessionId && visited && (
          <View style={chat ? styles.pane : styles.hidden} pointerEvents={chat ? "auto" : "none"} accessibilityElementsHidden={!chat} importantForAccessibility={chat ? "auto" : "no-hide-descendants"}>
            <ChatHistory id={sessionId} active={chat} />
          </View>
        )}
      </View>
    </View>
  );
}

function ChatHistory({ id, active }: { id: string; active: boolean }) {
  const { pick } = useLocale();
  const actions = useActions();
  const inset = useSharedValue(0);
  useSessionSubscription(id);
  const summary = useClient((s) => s.sessions[id]);
  const view = useClient((s) => s.views[id]);
  const ready = useClient((s) => s.ready[id]);
  const online = useClient((s) => s.status === "online");
  const loading = useClient((s) => !!s.loadingEarlier[id]);
  const workflows = useClient((s) => s.workflows[id]);
  const subagents = useClient((s) => s.subagents[id]);
  const cache = useRef<SessionDerivedCache | null>(null);
  const items = useMemo(() => {
    if (!view) return [];
    cache.current = deriveSessionItemsCached(cache.current, view.items, view.turnBreaks, workflows, subagents);
    return cache.current.timelineItems;
  }, [view, workflows, subagents]);
  if (!view || (!items.length && !view.startSeq)) {
    return !ready && online ? <ActivityIndicator style={styles.pane} /> : (
      <Text style={[styles.note, { color: colors.secondaryLabel }]}>{pick({ zh: "暂无会话消息", en: "No messages available", ja: "メッセージはありません" })}</Text>
    );
  }
  return (
    <TimelineSession.Provider value={id}>
      <Timeline items={items} agent={summary?.agent} turnBreaks={view.turnBreaks} turnDurations={view.turnDurations}
        turnActive={summary?.state === "running" || summary?.state === "waiting"} composerInset={inset} keyboardOffset={0}
        onFailedMessage={ignoreFailure}
        earlier={view.startSeq > 0 && online && ready ? { loading, paused: !active, load: () => actions.loadEarlier(id) } : undefined} />
    </TimelineSession.Provider>
  );
}

const ignoreFailure = () => {};
type Block = { key: string; text: string };

// Keep stable text blocks small enough for virtualization even for long build
// logs. The live VT parser remains mounted underneath and never sees old bytes.
function outputBlocks(raw: string, through: number): Block[] {
  const text = cleanTerminalOutputForAgent(raw, Infinity);
  const blocks: Block[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + 1600);
    if (end < text.length) {
      const newline = text.slice(start, end + 1).lastIndexOf("\n");
      if (newline > 0) end = start + newline;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    blocks.push({ key: through + "/" + start, text: text.slice(start, end) });
    start = text[end] === "\n" ? end + 1 : end;
  }
  return blocks;
}

function OutputHistory({ terminalId, throughFrame, recent }: Omit<Props, "onClose" | "sessionId">) {
  const { link } = useConnection();
  const { pick, t } = useLocale();
  const [blocks, setBlocks] = useState(() => throughFrame ? [] : outputBlocks(recent, 0));
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  const cursor = useRef(throughFrame);
  const prefix = useRef("");
  const request = useRef<symbol | null>(null);
  const reading = useRef(false);
  const load = useCallback(async () => {
    if (request.current || !cursor.current) return;
    const token = Symbol();
    request.current = token;
    setLoading(true);
    setError("");
    try {
      const through = cursor.current;
      const page = await readTerminalWindow(link, terminalId, through, () => request.current === token);
      if (request.current !== token) return;
      const raw = (page.data || (through === throughFrame ? recent : "")) + prefix.current;
      setTruncated(page.truncated);
      // Keep the partial first line for the preceding page. A PTY can split a
      // control sequence or a word at any frame boundary.
      const newline = raw.indexOf("\n");
      const split = page.afterFrame && newline >= 0 && newline < 8192 && newline < raw.length - 1 ? newline + 1 : 0;
      prefix.current = raw.slice(0, split);
      const added = outputBlocks(raw.slice(split), through);
      cursor.current = page.afterFrame;
      setBlocks((old) => [...added, ...old]);
    } catch (reason) {
      if (request.current === token) setError(describeActionError(reason));
    } finally {
      if (request.current === token) {
        request.current = null;
        setLoading(false);
      }
    }
  }, [link, terminalId, recent, throughFrame]);
  useEffect(() => {
    void load();
    return () => { request.current = null; };
  }, [load]);
  const more = truncated ? (
    <Text style={[styles.note, { color: colors.secondaryLabel }]}>{pick({ zh: "主机未保留更早的输出", en: "Earlier output is no longer available on the host", ja: "以前の出力はホストに残っていません" })}</Text>
  ) : cursor.current > 0 && (
    <Pressable accessibilityRole="button" style={styles.tab} disabled={loading} onPress={() => void load()}>
      {loading ? <ActivityIndicator /> : <Text style={[type.footnote, { color: colors.accent }]}>
        {error ? error + " · " + t("common.retry") : pick({ zh: "加载更早的输出", en: "Load earlier output", ja: "以前の出力を読み込む" })}
      </Text>}
    </Pressable>
  );
  if (!blocks.length) return more || <Text style={[styles.note, { color: colors.secondaryLabel }]}>{pick({ zh: "暂无终端输出", en: "No terminal output", ja: "出力はありません" })}</Text>;
  return (
    <LegendList data={blocks} keyExtractor={blockKey} renderItem={renderBlock} estimatedItemSize={360}
      initialScrollAtEnd maintainVisibleContentPosition recycleItems ListHeaderComponent={more || null}
      onScrollBeginDrag={() => { reading.current = true; }}
      onScroll={({ nativeEvent }) => {
        if (reading.current && nativeEvent.contentOffset.y < nativeEvent.layoutMeasurement.height * 1.5 && !error && !loading) {
          reading.current = false;
          void load();
        }
      }} scrollEventThrottle={48}
      contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 16 }} />
  );
}

const blockKey = (item: Block) => item.key;
const renderBlock = ({ item }: { item: Block }) => <Text selectable style={[styles.output, { color: colors.label }]}>{item.text}</Text>;
const styles = StyleSheet.create({
  pane: { ...StyleSheet.absoluteFill },
  hidden: { ...StyleSheet.absoluteFill, opacity: 0 },
  bar: { flexDirection: "row", alignItems: "center", paddingHorizontal: 10, gap: 4 },
  tab: { paddingHorizontal: 12, minHeight: 40, justifyContent: "center", alignItems: "center", borderRadius: radius.control },
  note: { ...type.callout, alignSelf: "center", marginTop: 24 },
  output: { fontFamily: mono, fontSize: 13, lineHeight: 19 },
});
