import type { SwarmPost, SwarmScreenshot, SwarmSnapshot } from "@linkshell/wire";
import { Image } from "expo-image";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, View } from "react-native";
import { AppMenu } from "@/components/app-menu";
import { Text, TextInput } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { StatusDot } from "@/components/status";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import {
  extractSwarmScreenshots,
  parseSwarmPostSegments,
  tagToneOf,
} from "@/lib/swarm-model";
import type { LoadedSwarmScreenshot } from "@/lib/use-swarm";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

const LONG_POST_CHARS = 380;
const LONG_POST_LINES = 7;

function tagStyles(tone: "ok" | "waiting" | "danger" | "neutral") {
  if (tone === "ok") return { bg: colors.okSoft, fg: colors.ok };
  if (tone === "waiting") return { bg: colors.waitingSoft, fg: colors.waiting };
  if (tone === "danger") return { bg: colors.dangerSoft, fg: colors.danger };
  return { bg: colors.fill, fg: colors.secondaryLabel };
}

const PostCard = memo(function PostCard({
  post,
  isCoordinator,
  highlighted,
  expanded,
  expanding,
  screenshots,
  loadingScreenshots,
  onToggleExpand,
  onSelectAgent,
  onJumpSeq,
  onRequestScreenshot,
  onOpenScreenshot,
}: {
  post: SwarmPost;
  isCoordinator: boolean;
  highlighted: boolean;
  expanded: boolean;
  expanding: boolean;
  screenshots: Readonly<Record<string, LoadedSwarmScreenshot>>;
  loadingScreenshots: ReadonlySet<string>;
  onToggleExpand: (post: SwarmPost) => void;
  onSelectAgent: (agent: string) => void;
  onJumpSeq: (seq: number) => void;
  onRequestScreenshot: (path: string) => void;
  onOpenScreenshot: (shot: SwarmScreenshot) => void;
}) {
  const { pick } = useLocale();
  const segments = useMemo(() => parseSwarmPostSegments(post.text), [post.text]);
  const isLong = Boolean(post.truncated) || post.text.length > LONG_POST_CHARS || post.text.split("\n").length > LONG_POST_LINES;
  const collapsed = isLong && !expanded;

  return (
    <View
      style={{
        backgroundColor: highlighted ? colors.accentSoft : colors.card,
        borderRadius: radius.card,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
        padding: 13,
        gap: 8,
      }}
    >
      {/* Header: #seq, agent name, kind/tags, time */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <View
          style={{
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: radius.chip,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
          }}
        >
          <Text style={[type.caption2, { fontFamily: mono, color: colors.secondaryLabel, fontWeight: "600" }]}>
            #{post.seq}
          </Text>
        </View>
        <Pressable
          onPress={() => {
            haptics.selection();
            onSelectAgent(post.agent);
          }}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: `按 @${post.agent} 筛选`, en: `Filter by @${post.agent}`, ja: `@${post.agent} で絞り込む` })}
          hitSlop={4}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, opacity: pressed ? 0.6 : 1 })}
        >
          <Text style={[type.footnote, { color: colors.label, fontWeight: "600" }]}>@{post.agent}</Text>
          {isCoordinator ? (
            <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: radius.chip, backgroundColor: colors.fill }}>
              <Text style={[type.caption2, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                {pick({ zh: "协调", en: "Coord", ja: "統括" })}
              </Text>
            </View>
          ) : null}
        </Pressable>
        {post.tags?.map((tag) => {
          const st = tagStyles(tagToneOf(tag));
          return (
            <View
              key={tag}
              style={{ paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: radius.chip, borderCurve: "continuous", backgroundColor: st.bg }}
            >
              <Text style={[type.caption2, { color: st.fg, fontWeight: "600" }]}>[{tag}]</Text>
            </View>
          );
        })}
        <View style={{ flex: 1 }} />
        {post.time ? (
          <Text style={[type.caption2, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
            {post.time}
          </Text>
        ) : null}
      </View>

      {/* Post body with rich inline @mentions, [tags], and tappable #seq links */}
      <Text
        selectable={!collapsed}
        numberOfLines={collapsed ? LONG_POST_LINES : undefined}
        style={[type.subhead, { color: colors.label, lineHeight: 21 }]}
      >
        {segments.map((seg, index) => {
          if (seg.kind === "mention") {
            return (
              <Text
                key={index}
                onPress={() => {
                  haptics.selection();
                  onSelectAgent(seg.target);
                }}
                style={{ color: colors.accent, fontWeight: "600" }}
              >
                {seg.text}
              </Text>
            );
          }
          if (seg.kind === "tag") {
            const st = tagStyles(seg.tone);
            return (
              <Text key={index} style={{ color: st.fg, fontWeight: "600" }}>
                {seg.text}
              </Text>
            );
          }
          if (seg.kind === "seq") {
            return (
              <Text
                key={index}
                onPress={() => {
                  haptics.selection();
                  onJumpSeq(seg.seq);
                }}
                style={{ color: colors.accent, fontFamily: mono, fontSize: 14, fontWeight: "600" }}
              >
                {seg.text}
              </Text>
            );
          }
          return <Text key={index}>{seg.text}</Text>;
        })}
      </Text>

      {/* Expand / Collapse long or truncated post */}
      {isLong ? (
        <Pressable
          disabled={expanding}
          onPress={() => {
            haptics.selection();
            onToggleExpand(post);
          }}
          accessibilityRole="button"
          hitSlop={6}
          style={({ pressed }) => ({
            alignSelf: "flex-start",
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: 28,
            opacity: pressed ? 0.6 : 1,
          })}
        >
          {expanding ? <ActivityIndicator size="small" color={colors.accent} style={{ transform: [{ scale: 0.72 }] }} /> : null}
          <Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>
            {expanding
              ? pick({ zh: "正在加载全文…", en: "Loading full post…", ja: "全文を読み込み中…" })
              : expanded && !post.truncated
                ? pick({ zh: "收起", en: "Show less", ja: "折りたたむ" })
                : pick({ zh: "展开全文", en: "Show full post", ja: "全文を表示" })}
          </Text>
        </Pressable>
      ) : null}

      {/* Inline post screenshots */}
      {post.screenshots && post.screenshots.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 }}>
          {post.screenshots.map((shot) => {
            const img = screenshots[shot.path];
            const isLoading = loadingScreenshots.has(shot.path);
            return (
              <Pressable
                key={shot.path}
                onPress={() => {
                  haptics.selection();
                  if (!img && !isLoading) onRequestScreenshot(shot.path);
                  onOpenScreenshot(shot);
                }}
                accessibilityRole="button"
                accessibilityLabel={shot.caption || shot.path}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  padding: 6,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  backgroundColor: colors.inset,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.separator,
                  maxWidth: "100%",
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                {img ? (
                  <Image source={{ uri: img.dataUrl }} style={{ width: 44, height: 34, borderRadius: radius.chip }} contentFit="cover" />
                ) : (
                  <View style={{ width: 44, height: 34, borderRadius: radius.chip, backgroundColor: colors.fill, alignItems: "center", justifyContent: "center" }}>
                    {isLoading ? <ActivityIndicator size="small" color={colors.tertiaryLabel} /> : <Icon sf="photo" md="image" size={15} color={colors.secondaryLabel} />}
                  </View>
                )}
                <Text numberOfLines={2} style={[type.caption, { flexShrink: 1, color: colors.secondaryLabel, maxWidth: 200 }]}>
                  {shot.caption || pick({ zh: "查看截图", en: "View screenshot", ja: "スクリーンショットを見る" })}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

export function SwarmBoardTab({
  snapshot,
  expandingSeqs,
  screenshots,
  loadingScreenshots,
  onExpandPost,
  onRequestScreenshot,
  onOpenScreenshot,
  bottomInset,
}: {
  snapshot: SwarmSnapshot;
  expandingSeqs: ReadonlySet<number>;
  screenshots: Readonly<Record<string, LoadedSwarmScreenshot>>;
  loadingScreenshots: ReadonlySet<string>;
  onExpandPost: (postSeq: number) => Promise<SwarmPost | undefined>;
  onRequestScreenshot: (path: string) => void;
  onOpenScreenshot: (all: SwarmScreenshot[], index: number) => void;
  bottomInset: number;
}) {
  const { pick, t } = useLocale();
  const contentWidth = useContentWidth();
  const wide = contentWidth >= 680;
  const [query, setQuery] = useState("");
  const [memberFilter, setMemberFilter] = useState<string | null>(null);
  const [expandedSeqs, setExpandedSeqs] = useState<ReadonlySet<number>>(() => new Set());
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const listRef = useRef<FlatList<SwarmPost>>(null);

  useEffect(() => () => clearTimeout(highlightTimerRef.current), []);

  const coordinators = useMemo(
    () => new Set(snapshot.members.filter((m) => m.role === "coordinator").map((m) => m.name)),
    [snapshot.members],
  );
  const memberNames = useMemo(() => {
    const names = new Set<string>(snapshot.members.map((m) => m.name));
    for (const post of snapshot.posts) names.add(post.agent);
    return [...names];
  }, [snapshot.members, snapshot.posts]);

  const allScreenshots = useMemo(() => extractSwarmScreenshots(snapshot.posts), [snapshot.posts]);

  const filteredPosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return snapshot.posts.filter((post) => {
      if (memberFilter && post.agent !== memberFilter) return false;
      if (!q) return true;
      return (
        post.agent.toLowerCase().includes(q) ||
        post.text.toLowerCase().includes(q) ||
        `#${post.seq}`.includes(q) ||
        (post.tags ?? []).some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [snapshot.posts, memberFilter, query]);

  const handleToggleExpand = useCallback(
    (post: SwarmPost) => {
      if (post.truncated) {
        void onExpandPost(post.seq).then((fullPost) => {
          if (fullPost) {
            setExpandedSeqs((prev) => new Set(prev).add(post.seq));
          }
        });
        return;
      }
      setExpandedSeqs((prev) => {
        const next = new Set(prev);
        if (!next.delete(post.seq)) next.add(post.seq);
        return next;
      });
    },
    [onExpandPost],
  );

  const handleSelectAgent = useCallback((agent: string) => {
    if (agent.toLowerCase() === "all") return;
    setMemberFilter((current) => (current === agent ? null : agent));
  }, []);

  const handleJumpSeq = useCallback(
    (seq: number) => {
      if (!snapshot.posts.some((p) => p.seq === seq)) return;
      let targetIndex = filteredPosts.findIndex((p) => p.seq === seq);
      if (targetIndex < 0) {
        // Clear filters only when the referenced post actually exists on the board.
        setMemberFilter(null);
        setQuery("");
        targetIndex = snapshot.posts.findIndex((p) => p.seq === seq);
      }
      if (targetIndex >= 0) {
        setTimeout(() => {
          try {
            listRef.current?.scrollToIndex({ index: targetIndex, animated: true, viewPosition: 0.25 });
          } catch {
            // Ignore scrollToIndex race if list height hasn't measured yet.
          }
        }, 60);
        setHighlightedSeq(seq);
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => setHighlightedSeq(null), 1800);
      }
    },
    [filteredPosts, snapshot.posts],
  );

  const handleOpenShot = useCallback(
    (shot: SwarmScreenshot) => {
      const idx = allScreenshots.findIndex((entry) => entry.seq === shot.seq && entry.path === shot.path);
      onOpenScreenshot(allScreenshots, idx >= 0 ? idx : 0);
    },
    [allScreenshots, onOpenScreenshot],
  );

  return (
    <View style={{ flex: 1 }}>
      {/* Compact single-row filter bar (search + member dropdown + Live badge) */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 16,
          paddingTop: 10,
          paddingBottom: 8,
          ...(wide ? { width: "100%", maxWidth: 960, alignSelf: "center" } : null),
        }}
      >
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            height: 36,
            paddingHorizontal: 10,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
          }}
        >
          <Icon sf="magnifyingglass" md="search" size={14} color={colors.tertiaryLabel} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={pick({ zh: "搜索动态、#序号、标签…", en: "Search posts, #seq, tags…", ja: "投稿・#番号・タグを検索…" })}
            placeholderTextColor={colors.placeholder as string}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            style={[type.footnote, { flex: 1, minWidth: 0, color: colors.label, paddingVertical: 6 }]}
          />
        </View>

        <AppMenu
          title={pick({ zh: "按成员筛选", en: "Filter by member", ja: "メンバーで絞り込み" })}
          shouldOpenOnLongPress={false}
          onOpenMenu={() => haptics.selection()}
          actions={[
            { id: "__all__", title: t("session.outlineAll"), state: memberFilter === null ? "on" : "off" },
            ...memberNames.map((name) => ({
              id: name,
              title: `@${name}`,
              state: memberFilter === name ? ("on" as const) : ("off" as const),
            })),
          ]}
          onPressAction={({ nativeEvent }) => setMemberFilter(nativeEvent.event === "__all__" ? null : nativeEvent.event)}
        >
          <View
            accessibilityRole="button"
            accessibilityLabel={memberFilter ? `@${memberFilter}` : pick({ zh: "全部成员", en: "All members", ja: "全員" })}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: 36,
              paddingHorizontal: 10,
              borderRadius: radius.control,
              borderCurve: "continuous",
              backgroundColor: memberFilter ? colors.accentSoft : colors.fill,
            }}
          >
            <Text
              numberOfLines={1}
              style={[
                type.caption,
                {
                  color: memberFilter ? colors.accent : colors.label,
                  fontWeight: "600",
                  maxWidth: 96,
                },
              ]}
            >
              {memberFilter ? `@${memberFilter}` : pick({ zh: "成员", en: "Member", ja: "メンバー" })}
            </Text>
            <Icon sf="chevron.up.chevron.down" md="unfold_more" size={10} color={memberFilter ? colors.accent : colors.tertiaryLabel} />
          </View>
        </AppMenu>

        {snapshot.live ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: 36,
              paddingHorizontal: 9,
              borderRadius: radius.control,
              borderCurve: "continuous",
              backgroundColor: colors.accentSoft,
            }}
          >
            <StatusDot color={colors.running} />
            <Text style={[type.caption2, { color: colors.running, fontWeight: "600" }]}>Live</Text>
          </View>
        ) : null}
      </View>

      <FlatList
        ref={listRef}
        data={filteredPosts}
        keyExtractor={(item) => String(item.seq)}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        onScrollToIndexFailed={({ index }) => {
          if (filteredPosts.length === 0) return;
          setTimeout(
            () => listRef.current?.scrollToIndex({ index: Math.min(index, filteredPosts.length - 1), animated: true }),
            120,
          );
        }}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 4,
          paddingBottom: bottomInset + 28,
          gap: 10,
          ...(wide ? { width: "100%", maxWidth: 960, alignSelf: "center" } : null),
        }}
        ListEmptyComponent={
          <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 56, gap: 8 }}>
            <Icon sf="text.bubble" md="forum" size={28} color={colors.tertiaryLabel} />
            <Text style={[type.subhead, { color: colors.secondaryLabel }]}>
              {query || memberFilter
                ? pick({ zh: "没有匹配的讨论记录", en: "No matching board posts", ja: "一致する投稿がありません" })
                : pick({ zh: "讨论板还没有发言", en: "No posts on the board yet", ja: "まだ投稿がありません" })}
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <PostCard
            post={item}
            isCoordinator={coordinators.has(item.agent)}
            highlighted={highlightedSeq === item.seq}
            expanded={expandedSeqs.has(item.seq)}
            expanding={expandingSeqs.has(item.seq)}
            screenshots={screenshots}
            loadingScreenshots={loadingScreenshots}
            onToggleExpand={handleToggleExpand}
            onSelectAgent={handleSelectAgent}
            onJumpSeq={handleJumpSeq}
            onRequestScreenshot={onRequestScreenshot}
            onOpenScreenshot={handleOpenShot}
          />
        )}
      />
    </View>
  );
}
