import { inboxLabel, type AgentInboxMessage } from "@linkshell/client-core";
import { router } from "expo-router";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { Markdown } from "@/components/markdown";
import { useClient } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Icon } from "../icon";
import { useTimelineSession } from "./context";

export function AgentInbox({ message }: { message: AgentInboxMessage }) {
  const [expanded, setExpanded] = useState(false);
  const { pick } = useLocale();
  const sessionId = useTimelineSession();
  const agents = useClient((state) => sessionId ? state.subagents[sessionId] : undefined);
  const matches = agents?.filter((agent) => agent.name === message.sender) ?? [];
  const call = message.kind === "teammate" && matches.length === 1 ? matches[0]!.toolCallId : undefined;
  // Another session's message names it by the app's own id (the Claude app's local_…): its title now, and a way there.
  const sender = useClient((state) => message.sessionId ? Object.values(state.sessions).find((session) => session.appId === message.sessionId) : undefined);
  const label = inboxLabel(message, sender?.title || undefined);
  return (
    <View style={{ backgroundColor: colors.inset, borderRadius: radius.card, borderCurve: "continuous", padding: 14, gap: 10 }}>
      <Pressable
        onPress={() => { haptics.selection(); setExpanded((value) => !value); }}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${label}${message.summary ? pick({ zh: `：${message.summary}`, en: `: ${message.summary}`, ja: `：${message.summary}` }) : ""}`}
        style={{ gap: 8, minHeight: 44, justifyContent: "center" }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {/* Grey: a teammate's own colour, mapped onto green / amber / red, read as a state it isn't. */}
          <Icon sf="bubble.left.fill" md="chat_bubble" size={14} color={colors.secondaryLabel} />
          <Text style={[type.footnote, { flex: 1, color: colors.secondaryLabel, fontWeight: "600" }]}>{label}</Text>
          <Icon sf={expanded ? "chevron.up" : "chevron.down"} md={expanded ? "expand_less" : "expand_more"} size={12} color={colors.tertiaryLabel} />
        </View>
        {message.summary ? <Text numberOfLines={expanded ? undefined : 3} style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{message.summary}</Text> : null}
      </Pressable>
      {expanded && message.body ? <Markdown text={message.body} /> : <Text numberOfLines={3} style={[type.subhead, { color: colors.secondaryLabel }]}>{message.body || pick({ zh: "当前空闲，等待后续任务。", en: "Idle, waiting for the next task.", ja: "待機中。次のタスクを待っています。" })}</Text>}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
        {message.body ? <Pressable onPress={() => { haptics.selection(); setExpanded((value) => !value); }} accessibilityRole="button" accessibilityState={{ expanded }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>{expanded ? pick({ zh: "收起", en: "Show less", ja: "閉じる" }) : pick({ zh: "展开全文", en: "Show all", ja: "全文を表示" })}</Text>
        </Pressable> : null}
        {sender ? <Pressable
          onPress={() => router.push({ pathname: "/session/[id]", params: { id: sender.id } })}
          accessibilityRole="button" accessibilityLabel={pick({ zh: `打开会话 ${sender.title || message.sender}`, en: `Open session ${sender.title || message.sender}`, ja: `セッション ${sender.title || message.sender} を開く` })} style={{ minHeight: 44, justifyContent: "center" }}
        ><Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>{pick({ zh: "打开会话", en: "Open Session", ja: "セッションへ" })}</Text></Pressable> : null}
        {sessionId && call ? <Pressable
          onPress={() => router.push({ pathname: "/session/[id]/agent/[call]", params: { id: sessionId, call } })}
          accessibilityRole="button" accessibilityLabel={pick({ zh: `查看 @${message.sender} 的过程`, en: `View @${message.sender}'s steps`, ja: `@${message.sender} の過程を見る` })} style={{ minHeight: 44, justifyContent: "center" }}
        ><Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>{pick({ zh: "查看过程", en: "View Steps", ja: "過程を見る" })}</Text></Pressable> : null}
      </View>
    </View>
  );
}
