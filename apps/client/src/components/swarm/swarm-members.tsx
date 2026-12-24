import type { SwarmMember, SwarmPost, SwarmSnapshot } from "@linkshell/wire";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { PressableFeedback } from "@/components/pressable-feedback";
import { StatusDot } from "@/components/status";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { AnimatedChevron, SmoothDisclosure } from "@/lib/motion";
import { groupSwarmMembers, isSwarmMemberRetired, latestMemberPost } from "@/lib/swarm-model";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

function MemberCard({
  sessionId,
  member,
  latestPost,
}: {
  sessionId: string;
  member: SwarmMember;
  latestPost?: SwarmPost;
}) {
  const { pick } = useLocale();
  const retired = isSwarmMemberRetired(member);
  const canOpen = Boolean(member.toolCallId);

  const stateLabel =
    member.state === "working"
      ? pick({ zh: "工作中", en: "Working", ja: "作業中" })
      : member.state === "waiting"
        ? pick({ zh: "待命中", en: "Standing by", ja: "待機中" })
        : member.killed || member.state === "killed"
          ? pick({ zh: "已结束", en: "Killed", ja: "終了" })
          : pick({ zh: "已停止", en: "Stopped", ja: "停止" });

  const stateColor = retired
    ? colors.tertiaryLabel
    : member.state === "working"
      ? colors.running
      : colors.waiting;

  const inner = (
    <View
      style={{
        backgroundColor: colors.card,
        borderRadius: radius.card,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
        padding: 14,
        gap: 8,
        opacity: retired ? 0.72 : 1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <StatusDot color={stateColor} />
        <Text numberOfLines={1} style={[type.callout, { flex: 1, color: colors.label, fontWeight: "600" }]}>
          @{member.name}
        </Text>
        <Text style={[type.caption, { color: stateColor, fontWeight: "600" }]}>{stateLabel}</Text>
        {canOpen ? <Icon sf="chevron.right" md="chevron_right" size={11} color={colors.tertiaryLabel} weight="semibold" /> : null}
      </View>

      {(member.model || member.workspaceMode) ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {member.model ? (
            <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.chip, backgroundColor: colors.fill }}>
              <Text numberOfLines={1} style={[type.caption2, { color: colors.secondaryLabel, fontFamily: mono }]}>
                {member.model}
              </Text>
            </View>
          ) : null}
          {member.workspaceMode ? (
            <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.chip, backgroundColor: colors.fill }}>
              <Text style={[type.caption2, { color: colors.secondaryLabel }]}>
                {member.workspaceMode}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {member.task ? (
        <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
          {member.task}
        </Text>
      ) : null}

      {member.currentActivity && !retired ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 9,
            paddingVertical: 6,
            borderRadius: radius.chip,
            borderCurve: "continuous",
            backgroundColor: colors.inset,
          }}
        >
          <Icon sf="bolt.horizontal" md="bolt" size={12} color={colors.running} />
          <Text numberOfLines={2} style={[type.caption, { flex: 1, color: colors.label }]}>
            {member.currentActivity}
          </Text>
        </View>
      ) : null}

      {latestPost ? (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: colors.separator,
            paddingTop: 7,
            gap: 2,
          }}
        >
          <Text style={[type.caption2, { color: colors.tertiaryLabel, fontFamily: mono }]}>
            {pick({ zh: `最近发言 #${latestPost.seq}`, en: `Latest post #${latestPost.seq}`, ja: `最新の投稿 #${latestPost.seq}` })}
          </Text>
          <Text numberOfLines={2} style={[type.caption, { color: colors.secondaryLabel }]}>
            {latestPost.text}
          </Text>
        </View>
      ) : null}
    </View>
  );

  if (!canOpen) return inner;
  return (
    <PressableFeedback
      onPress={() => {
        haptics.selection();
        router.push({ pathname: "/session/[id]/agent/[call]", params: { id: sessionId, call: member.toolCallId! } });
      }}
      accessibilityRole="button"
      accessibilityLabel={pick({
        zh: `查看 @${member.name} 的子代理详情`,
        en: `Open @${member.name} subagent detail`,
        ja: `@${member.name} のサブエージェント詳細を開く`,
      })}
    >
      {inner}
    </PressableFeedback>
  );
}

function MemberGroup({
  title,
  count,
  members,
  sessionId,
  posts,
  wide,
  collapsible = false,
  defaultOpen = true,
}: {
  title: string;
  count: number;
  members: readonly SwarmMember[];
  sessionId: string;
  posts: readonly SwarmSnapshot["posts"][number][];
  wide: boolean;
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (members.length === 0) return null;

  const grid = (
    <View style={{ flexDirection: wide ? "row" : "column", flexWrap: wide ? "wrap" : "nowrap", gap: 10 }}>
      {members.map((member) => (
        <View key={member.name} style={wide ? { width: "48.8%", flexGrow: 1 } : undefined}>
          <MemberCard sessionId={sessionId} member={member} latestPost={latestMemberPost(posts, member)} />
        </View>
      ))}
    </View>
  );

  return (
    <View style={{ gap: 8 }}>
      {collapsible ? (
        <Pressable
          onPress={() => {
            haptics.selection();
            setOpen((value) => !value);
          }}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 4,
            minHeight: 34,
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <AnimatedChevron open={open} direction="right" size={11} color={colors.tertiaryLabel} />
          <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600" }]}>{title}</Text>
          <Text style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{count}</Text>
        </Pressable>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 4 }}>
          <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600" }]}>{title}</Text>
          <Text style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{count}</Text>
        </View>
      )}
      {collapsible ? <SmoothDisclosure open={open}>{grid}</SmoothDisclosure> : grid}
    </View>
  );
}

export function SwarmMembersTab({
  sessionId,
  snapshot,
  bottomInset,
}: {
  sessionId: string;
  snapshot: SwarmSnapshot;
  bottomInset: number;
}) {
  const { pick } = useLocale();
  const contentWidth = useContentWidth();
  const wide = contentWidth >= 680;
  const groups = useMemo(() => groupSwarmMembers(snapshot.members), [snapshot.members]);
  const hasNonRetired = groups.coordinators.length + groups.active.length + groups.standingBy.length > 0;

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: bottomInset + 28,
        gap: 18,
        ...(wide ? { width: "100%", maxWidth: 960, alignSelf: "center" } : null),
      }}
    >
      <MemberGroup
        title={pick({ zh: "协调者", en: "Coordinator", ja: "コーディネーター" })}
        count={groups.coordinators.length}
        members={groups.coordinators}
        sessionId={sessionId}
        posts={snapshot.posts}
        wide={wide}
      />
      <MemberGroup
        title={pick({ zh: "工作中", en: "Active", ja: "作業中" })}
        count={groups.active.length}
        members={groups.active}
        sessionId={sessionId}
        posts={snapshot.posts}
        wide={wide}
      />
      <MemberGroup
        title={pick({ zh: "待命中", en: "Standing By", ja: "待機中" })}
        count={groups.standingBy.length}
        members={groups.standingBy}
        sessionId={sessionId}
        posts={snapshot.posts}
        wide={wide}
      />
      <MemberGroup
        title={pick({ zh: "已结束", en: "Retired", ja: "終了済み" })}
        count={groups.retired.length}
        members={groups.retired}
        sessionId={sessionId}
        posts={snapshot.posts}
        wide={wide}
        collapsible
        defaultOpen={!hasNonRetired}
      />
    </ScrollView>
  );
}
