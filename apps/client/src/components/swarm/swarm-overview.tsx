import type { SwarmMember, SwarmScreenshot, SwarmSnapshot } from "@linkshell/wire";
import { Image } from "expo-image";
import { router } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { StatusDot } from "@/components/status";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { AnimatedChevron, SmoothDisclosure } from "@/lib/motion";
import {
  deriveSwarmAtSeq,
  extractSwarmScreenshots,
  isSwarmMemberRetired,
  type SwarmMemberAtSeq,
  type SwarmThreadAtSeq,
} from "@/lib/swarm-model";
import type { LoadedSwarmScreenshot } from "@/lib/use-swarm";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

function memberStateColor(member: Pick<SwarmMember, "killed" | "state">) {
  if (isSwarmMemberRetired(member)) return colors.tertiaryLabel;
  if (member.state === "working") return colors.running;
  return colors.waiting;
}

function threadMemberColor(member: SwarmMemberAtSeq) {
  if (member.retired) return colors.tertiaryLabel;
  if (member.done) return colors.ok;
  if (member.active) return colors.running;
  if (member.state === "stopped") return colors.tertiaryLabel;
  return colors.waiting;
}

function ThreadCard({
  sessionId,
  thread,
  onOpenMembers,
}: {
  sessionId: string;
  thread: SwarmThreadAtSeq;
  onOpenMembers: () => void;
}) {
  const { pick } = useLocale();
  const [open, setOpen] = useState(thread.doneCount < thread.totalCount && thread.totalCount > 0);
  const completed = thread.totalCount > 0 && thread.doneCount === thread.totalCount;

  const statusTextFor = (member: SwarmMemberAtSeq) => {
    if (member.retired) return pick({ zh: "已结束", en: "Retired", ja: "終了" });
    if (member.done) return pick({ zh: "已完成", en: "Done", ja: "完了" });
    if (member.active) return pick({ zh: "工作中", en: "Working", ja: "作業中" });
    if (member.state === "stopped") return pick({ zh: "已停止", en: "Stopped", ja: "停止" });
    return pick({ zh: "待命中", en: "Waiting", ja: "待機中" });
  };

  const openMember = (member: SwarmMemberAtSeq) => {
    haptics.selection();
    if (member.toolCallId) {
      router.push({ pathname: "/session/[id]/agent/[call]", params: { id: sessionId, call: member.toolCallId } });
    } else {
      onOpenMembers();
    }
  };

  return (
    <View
      style={{
        backgroundColor: colors.card,
        borderRadius: radius.card,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
        padding: 14,
        gap: 10,
      }}
    >
      <Pressable
        onPress={() => {
          haptics.selection();
          setOpen((value) => !value);
        }}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={{ gap: 8 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text numberOfLines={2} style={[type.subhead, { flex: 1, color: colors.label, fontWeight: "600" }]}>
            {thread.title}
          </Text>
          {thread.totalCount > 0 ? (
            <Text
              style={[
                type.caption,
                {
                  color: completed ? colors.ok : colors.secondaryLabel,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                },
              ]}
            >
              {thread.doneCount}/{thread.totalCount}
            </Text>
          ) : null}
          {thread.totalCount > 0 ? <AnimatedChevron open={open} size={11} color={colors.tertiaryLabel} /> : null}
        </View>
        {thread.goal ? (
          <Text numberOfLines={open ? undefined : 2} style={[type.footnote, { color: colors.secondaryLabel }]}>
            {thread.goal}
          </Text>
        ) : null}
        {thread.totalCount > 0 ? (
          <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.fill, overflow: "hidden" }}>
            <View
              style={{
                width: `${Math.round(thread.ratio * 100)}%`,
                height: 4,
                borderRadius: 2,
                backgroundColor: completed ? colors.ok : colors.accent,
              }}
            />
          </View>
        ) : null}
      </Pressable>

      {/* Member chips with semantic status dots */}
      {thread.members.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {thread.members.map((member) => {
            const dotColor = threadMemberColor(member);
            return (
              <Pressable
                key={member.name}
                onPress={() => openMember(member)}
                accessibilityRole="button"
                accessibilityLabel={`@${member.name} · ${statusTextFor(member)}`}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: radius.chip,
                  borderCurve: "continuous",
                  backgroundColor: colors.inset,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.separator,
                  opacity: member.retired ? 0.62 : pressed ? 0.6 : 1,
                })}
              >
                <StatusDot color={dotColor} />
                <Text
                  numberOfLines={1}
                  style={[
                    type.caption,
                    {
                      color: member.done && !member.active ? colors.secondaryLabel : colors.label,
                      fontWeight: "500",
                      maxWidth: 132,
                    },
                  ]}
                >
                  @{member.name}
                </Text>
                {member.done ? <Icon sf="checkmark" md="check" size={10} color={colors.ok} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Readable full-width member task descriptions */}
      <SmoothDisclosure open={open && thread.members.length > 0}>
        <View
          style={{
            gap: 8,
            paddingTop: 8,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: colors.separator,
          }}
        >
          {thread.members.map((member) => {
            const tone = threadMemberColor(member);
            const iconName = member.done
              ? ({ sf: "checkmark.circle.fill", md: "check_circle" } as const)
              : member.active
                ? ({ sf: "circle.dotted", md: "pending" } as const)
                : ({ sf: "circle", md: "radio_button_unchecked" } as const);
            return (
              <Pressable
                key={member.name}
                onPress={() => openMember(member)}
                accessibilityRole="button"
                style={({ pressed }) => ({
                  gap: 3,
                  opacity: member.retired ? 0.68 : pressed ? 0.65 : 1,
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                  <Icon sf={iconName.sf} md={iconName.md} size={14} color={tone} />
                  <Text
                    numberOfLines={1}
                    style={[
                      type.footnote,
                      {
                        flex: 1,
                        color: member.done && !member.active ? colors.secondaryLabel : colors.label,
                        fontWeight: "600",
                      },
                    ]}
                  >
                    @{member.name}
                  </Text>
                  <Text style={[type.caption2, { color: tone, fontWeight: "600" }]}>
                    {statusTextFor(member)}
                  </Text>
                </View>
                {member.task ? (
                  <Text
                    numberOfLines={3}
                    style={[type.footnote, { color: colors.secondaryLabel, paddingLeft: 21, lineHeight: 18 }]}
                  >
                    {member.task}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </SmoothDisclosure>

      {thread.totalCount === 0 ? (
        <Text style={[type.caption, { color: colors.tertiaryLabel }]}>
          {pick({ zh: "暂无分配成员", en: "No members assigned", ja: "担当メンバーなし" })}
        </Text>
      ) : null}
    </View>
  );
}

function ScreenshotThumbCard({
  shot,
  loaded,
  loading,
  failed,
  width,
  onRequestLoad,
  onPress,
}: {
  shot: SwarmScreenshot;
  loaded?: LoadedSwarmScreenshot;
  loading: boolean;
  failed: boolean;
  width: number;
  onRequestLoad: (path: string) => void;
  onPress: () => void;
}) {
  const { pick } = useLocale();

  useEffect(() => {
    if (!loaded && !loading && !failed) {
      onRequestLoad(shot.path);
    }
  }, [shot.path, loaded, loading, failed, onRequestLoad]);

  return (
    <Pressable
      onPress={() => {
        haptics.selection();
        if (failed && !loading) onRequestLoad(shot.path);
        onPress();
      }}
      accessibilityRole="button"
      accessibilityLabel={shot.caption || `@${shot.agent} #${shot.seq}`}
      style={({ pressed }) => ({
        width,
        backgroundColor: colors.card,
        borderRadius: radius.card,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
        overflow: "hidden",
        opacity: pressed ? 0.72 : 1,
      })}
    >
      <View
        style={{
          width: "100%",
          height: 118,
          backgroundColor: colors.inset,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {loaded ? (
          <Image source={{ uri: loaded.dataUrl }} style={{ width: "100%", height: "100%" }} contentFit="cover" />
        ) : loading ? (
          <ActivityIndicator size="small" color={colors.tertiaryLabel} />
        ) : (
          <View style={{ alignItems: "center", gap: 4, paddingHorizontal: 10 }}>
            <Icon sf="photo" md="image" size={20} color={colors.tertiaryLabel} />
            <Text style={[type.caption2, { color: colors.tertiaryLabel }]}>
              {failed
                ? pick({ zh: "轻点重试", en: "Tap to retry", ja: "タップで再試行" })
                : pick({ zh: "轻点加载截图", en: "Tap to load", ja: "タップで表示" })}
            </Text>
          </View>
        )}
      </View>
      <View style={{ padding: 10, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={[type.caption, { flex: 1, color: colors.label, fontWeight: "600" }]}>
            @{shot.agent}
          </Text>
          <Text style={[type.caption2, { color: colors.tertiaryLabel, fontFamily: mono }]}>#{shot.seq}</Text>
        </View>
        {shot.caption ? (
          <Text numberOfLines={2} style={[type.caption, { color: colors.secondaryLabel }]}>
            {shot.caption}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

export function SwarmOverviewTab({
  sessionId,
  snapshot,
  screenshots,
  loadingScreenshots,
  failedScreenshots,
  onRequestScreenshot,
  onOpenScreenshot,
  onOpenMembers,
  bottomInset,
}: {
  sessionId: string;
  snapshot: SwarmSnapshot;
  screenshots: Readonly<Record<string, LoadedSwarmScreenshot>>;
  loadingScreenshots: ReadonlySet<string>;
  failedScreenshots: ReadonlySet<string>;
  onRequestScreenshot: (path: string) => void;
  onOpenScreenshot: (all: SwarmScreenshot[], index: number) => void;
  onOpenMembers: () => void;
  bottomInset: number;
}) {
  const { pick } = useLocale();
  const contentWidth = useContentWidth();
  const wide = contentWidth >= 680;
  const otherThreadTitle = pick({ zh: "其他", en: "Other", ja: "その他" });

  const derived = useMemo(
    () => deriveSwarmAtSeq(snapshot, snapshot.head, otherThreadTitle),
    [snapshot, otherThreadTitle],
  );
  const allScreenshots = useMemo(() => extractSwarmScreenshots(snapshot.posts), [snapshot.posts]);

  const workingCount = snapshot.members.filter((m) => m.state === "working" && !isSwarmMemberRetired(m)).length;
  const waitingCount = snapshot.members.filter((m) => m.state === "waiting" && !isSwarmMemberRetired(m)).length;
  const retiredCount = snapshot.members.filter((m) => isSwarmMemberRetired(m)).length;
  const overallRatio = derived.totalWorkers > 0 ? derived.doneWorkers / derived.totalWorkers : 0;
  const allWorkersDone = derived.totalWorkers > 0 && derived.doneWorkers >= derived.totalWorkers;

  const threads = derived.threads;
  const goal = snapshot.plan?.goal;

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: bottomInset + 28,
        gap: 16,
        ...(wide ? { width: "100%", maxWidth: 960, alignSelf: "center" } : null),
      }}
    >
      {/* Top Status & Goal Card */}
      <View
        style={{
          backgroundColor: colors.card,
          borderRadius: radius.card,
          borderCurve: "continuous",
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.separator,
          padding: 16,
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon sf="hexagon.fill" md="hub" size={16} color={snapshot.live ? colors.running : colors.secondaryLabel} />
          <Text numberOfLines={2} style={[type.headline, { flex: 1, color: colors.label }]}>
            {goal?.title || snapshot.title || pick({ zh: "Swarm 协作任务", en: "Swarm Mission", ja: "Swarm ミッション" })}
          </Text>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 8,
              paddingVertical: 3,
              borderRadius: radius.chip,
              borderCurve: "continuous",
              backgroundColor: snapshot.live ? colors.accentSoft : colors.fill,
            }}
          >
            {snapshot.live ? <StatusDot color={colors.running} /> : null}
            <Text style={[type.caption, { color: snapshot.live ? colors.running : colors.secondaryLabel, fontWeight: "600" }]}>
              {snapshot.live ? "Live" : pick({ zh: "已结束", en: "Ended", ja: "終了" })}
            </Text>
          </View>
        </View>

        {goal?.line ? (
          <Text selectable style={[type.subhead, { color: colors.secondaryLabel }]}>
            {goal.line}
          </Text>
        ) : null}

        {derived.totalWorkers > 0 ? (
          <View style={{ gap: 5 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={[type.caption, { color: colors.secondaryLabel }]}>
                {pick({
                  zh: `成员完成进度`,
                  en: `Worker progress`,
                  ja: `ワーカー進捗`,
                })}
              </Text>
              <Text
                style={[
                  type.caption,
                  {
                    color: allWorkersDone ? colors.ok : colors.label,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                  },
                ]}
              >
                {derived.doneWorkers}/{derived.totalWorkers}
              </Text>
            </View>
            <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.fill, overflow: "hidden" }}>
              <View
                style={{
                  width: `${Math.round(overallRatio * 100)}%`,
                  height: 4,
                  borderRadius: 2,
                  backgroundColor: allWorkersDone ? colors.ok : colors.accent,
                }}
              />
            </View>
          </View>
        ) : null}

        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            gap: 14,
            paddingTop: 8,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: colors.separator,
          }}
        >
          <StatChip label={pick({ zh: "工作中", en: "Working", ja: "作業中" })} value={String(workingCount)} tone={workingCount > 0 ? colors.running : colors.label} />
          <StatChip label={pick({ zh: "待命", en: "Waiting", ja: "待機" })} value={String(waitingCount)} tone={waitingCount > 0 ? colors.waiting : colors.secondaryLabel} />
          {retiredCount > 0 ? (
            <StatChip label={pick({ zh: "已结束", en: "Retired", ja: "終了" })} value={String(retiredCount)} tone={colors.tertiaryLabel} />
          ) : null}
          <StatChip label={pick({ zh: "讨论动态", en: "Posts", ja: "投稿" })} value={String(snapshot.head || snapshot.posts.length)} tone={colors.label} />
        </View>
      </View>

      {/* Member Status Dots Strip */}
      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 4 }}>
          <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600" }]}>
            {pick({ zh: `编队成员（${snapshot.members.length}）`, en: `Members (${snapshot.members.length})`, ja: `メンバー（${snapshot.members.length}）` })}
          </Text>
          <Pressable
            onPress={() => {
              haptics.selection();
              onOpenMembers();
            }}
            accessibilityRole="button"
            hitSlop={6}
            style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
          >
            <Text style={[type.footnote, { color: colors.accent, fontWeight: "500" }]}>
              {pick({ zh: "查看全部", en: "View all", ja: "すべて表示" })}
            </Text>
          </Pressable>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {snapshot.members.map((member) => {
            const retired = isSwarmMemberRetired(member);
            const canOpenAgent = Boolean(member.toolCallId);
            return (
              <Pressable
                key={member.name}
                onPress={() => {
                  haptics.selection();
                  if (member.toolCallId) {
                    router.push({ pathname: "/session/[id]/agent/[call]", params: { id: sessionId, call: member.toolCallId } });
                  } else {
                    onOpenMembers();
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={`@${member.name}`}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  backgroundColor: colors.card,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.separator,
                  opacity: retired ? 0.62 : pressed ? 0.6 : 1,
                })}
              >
                <StatusDot color={memberStateColor(member)} />
                <Text numberOfLines={1} style={[type.footnote, { color: colors.label, fontWeight: member.role === "coordinator" ? "600" : "500", maxWidth: 140 }]}>
                  {member.name}
                </Text>
                {member.role === "coordinator" ? (
                  <Icon sf="crown" md="stars" size={11} color={colors.tertiaryLabel} />
                ) : null}
                {canOpenAgent ? <Icon sf="chevron.right" md="chevron_right" size={10} color={colors.tertiaryLabel} /> : null}
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Threads Progress (plan.threads + automatic Other group) */}
      {threads.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600", paddingHorizontal: 4 }]}>
            {pick({ zh: `协作主线（${threads.length}）`, en: `Threads (${threads.length})`, ja: `スレッド（${threads.length}）` })}
          </Text>
          <View style={{ flexDirection: wide ? "row" : "column", flexWrap: wide ? "wrap" : "nowrap", gap: 10 }}>
            {threads.map((thread) => (
              <View key={thread.id} style={wide ? { width: "48.8%", flexGrow: 1 } : undefined}>
                <ThreadCard sessionId={sessionId} thread={thread} onOpenMembers={onOpenMembers} />
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {/* Screenshot Timeline */}
      <View style={{ gap: 8 }}>
        <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600", paddingHorizontal: 4 }]}>
          {pick({
            zh: allScreenshots.length > 0 ? `截图时间线（${allScreenshots.length}）` : "截图时间线",
            en: allScreenshots.length > 0 ? `Screenshot Timeline (${allScreenshots.length})` : "Screenshot Timeline",
            ja: allScreenshots.length > 0 ? `スクリーンショット（${allScreenshots.length}）` : "スクリーンショット",
          })}
        </Text>
        {allScreenshots.length === 0 ? (
          <View
            style={{
              backgroundColor: colors.card,
              borderRadius: radius.card,
              borderCurve: "continuous",
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.separator,
              padding: 16,
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
            }}
          >
            <Icon sf="photo.on.rectangle" md="photo_library" size={18} color={colors.tertiaryLabel} />
            <Text style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>
              {pick({
                zh: "成员在讨论板附上截图后，会按时间顺序展示在这里。",
                en: "Screenshots posted to the board appear here in chronological order.",
                ja: "ボードに投稿されたスクリーンショットが時系列でここに表示されます。",
              })}
            </Text>
          </View>
        ) : (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginHorizontal: -16 }}
            contentContainerStyle={{ gap: 10, paddingHorizontal: 16 }}
          >
            {allScreenshots.map((shot, index) => (
              <ScreenshotThumbCard
                key={`${shot.seq}:${shot.path}`}
                shot={shot}
                loaded={screenshots[shot.path]}
                loading={loadingScreenshots.has(shot.path)}
                failed={failedScreenshots.has(shot.path)}
                width={wide ? 236 : 204}
                onRequestLoad={onRequestScreenshot}
                onPress={() => onOpenScreenshot(allScreenshots, index)}
              />
            ))}
          </ScrollView>
        )}
      </View>
    </ScrollView>
  );
}

function StatChip({ label, value, tone }: { label: string; value: string; tone: ReturnType<typeof memberStateColor> }) {
  return (
    <View style={{ gap: 1 }}>
      <Text style={[type.caption2, { color: colors.tertiaryLabel }]}>{label}</Text>
      <Text style={[type.headline, { color: tone, fontVariant: ["tabular-nums"] }]}>{value}</Text>
    </View>
  );
}
