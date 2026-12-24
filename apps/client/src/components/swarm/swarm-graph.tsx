import type { SwarmSnapshot } from "@linkshell/wire";
import { router } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, PanResponder, Pressable, ScrollView, StyleSheet, useColorScheme, View } from "react-native";
import Svg, { Circle, Defs, G, Marker, Path, Polygon, Rect, Text as SvgText } from "react-native-svg";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { StatusDot } from "@/components/status";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import {
  buildMentionGraph,
  computeHiveLayout,
  deriveSwarmAtSeq,
  latestMemberPost,
  replaySwarmAtSeq,
  type SwarmMemberAtSeq,
} from "@/lib/swarm-model";
import brandColors from "@/theme/brand-colors.json";
import { colors, palette } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

type GraphMode = "hive" | "mentions";

export function SwarmGraphTab({
  sessionId,
  snapshot,
  bottomInset,
}: {
  sessionId: string;
  snapshot: SwarmSnapshot;
  bottomInset: number;
}) {
  const { pick } = useLocale();
  const focused = useIsFocused();
  const isDark = useColorScheme() === "dark";
  const contentWidth = useContentWidth();
  const wide = contentWidth >= 680;
  const schemeIdx = isDark ? 1 : 0;

  const [graphMode, setGraphMode] = useState<GraphMode>("hive");
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const [selectedName, setSelectedName] = useState<string | null>(null);

  // Timeline playback state (`1..N`, with `livePinned` tracking newest `head` automatically).
  const posts = snapshot.posts;
  const minSeq = posts.length > 0 ? posts[0]!.seq : 0;
  const maxSeq = posts.length > 0 ? posts[posts.length - 1]!.seq : snapshot.head;
  const [livePinned, setLivePinned] = useState(true);
  const [playbackSeq, setPlaybackSeq] = useState(maxSeq);
  const [playing, setPlaying] = useState(false);

  const effectiveSeq = livePinned ? maxSeq : playbackSeq;
  const playbackSeqRef = useRef(effectiveSeq);
  playbackSeqRef.current = effectiveSeq;

  useEffect(() => {
    if (livePinned) setPlaybackSeq(maxSeq);
    else if (playbackSeq > maxSeq) setPlaybackSeq(maxSeq);
    else if (playbackSeq < minSeq && minSeq > 0) setPlaybackSeq(minSeq);
  }, [livePinned, maxSeq, minSeq, playbackSeq]);

  // Auto-pause playback when screen blurs or app leaves foreground.
  useEffect(() => {
    if (!focused && playing) setPlaying(false);
  }, [focused, playing]);

  useEffect(() => {
    if (!playing) return;
    const sub = AppState.addEventListener("change", (next) => {
      if (next !== "active") setPlaying(false);
    });
    return () => sub.remove();
  }, [playing]);

  // Pure auto-advance timer during playback (no side-effects inside state updaters).
  useEffect(() => {
    if (!playing || !focused || posts.length === 0) return;
    const timer = setInterval(() => {
      const idx = posts.findIndex((p) => p.seq > playbackSeqRef.current);
      if (idx < 0) {
        playbackSeqRef.current = maxSeq;
        setPlaybackSeq(maxSeq);
        setPlaying(false);
        setLivePinned(true);
        return;
      }
      const nextSeq = posts[idx]!.seq;
      playbackSeqRef.current = nextSeq;
      setPlaybackSeq(nextSeq);
      if (nextSeq >= maxSeq) {
        setPlaying(false);
        setLivePinned(true);
      }
    }, 900);
    return () => clearInterval(timer);
  }, [playing, focused, posts, maxSeq]);

  const otherThreadTitle = pick({ zh: "其他", en: "Other", ja: "その他" });
  const coordinatorLabel = pick({ zh: "协调者", en: "Coordinator", ja: "統括" });

  const frame = useMemo(() => replaySwarmAtSeq(snapshot, effectiveSeq), [snapshot, effectiveSeq]);
  const derived = useMemo(
    () => deriveSwarmAtSeq(snapshot, effectiveSeq, otherThreadTitle),
    [snapshot, effectiveSeq, otherThreadTitle],
  );

  const [canvasWidth, setCanvasWidth] = useState(Math.min(540, Math.max(300, contentWidth - 32)));
  const svgWidth = Math.max(280, canvasWidth);
  const mentionsHeight = wide ? 340 : 306;

  const svgTheme = useMemo(
    () => ({
      bg: brandColors.card[schemeIdx],
      hexFill: brandColors.userBubble[schemeIdx],
      hexRetiredFill: brandColors.inset[schemeIdx],
      hexActiveFill: brandColors.accentSoft[schemeIdx],
      hexOkFill: brandColors.okSoft[schemeIdx],
      hexWaitingFill: brandColors.waitingSoft[schemeIdx],
      accent: brandColors.accent[schemeIdx],
      waiting: brandColors.waiting[schemeIdx],
      ok: brandColors.ok[schemeIdx],
      label: palette[isDark ? "dark" : "light"].label,
      secondary: palette[isDark ? "dark" : "light"].secondaryLabel,
      tertiary: palette[isDark ? "dark" : "light"].tertiaryLabel,
      edge: isDark ? "rgba(255,255,255,0.24)" : "rgba(26,25,24,0.22)",
      edgeMuted: isDark ? "rgba(255,255,255,0.18)" : "rgba(26,25,24,0.16)",
      strokeMuted: isDark ? "rgba(255,255,255,0.14)" : "rgba(26,25,24,0.14)",
    }),
    [isDark, schemeIdx],
  );

  const hiveLayout = useMemo(
    () =>
      computeHiveLayout(derived, {
        width: svgWidth,
        maxHeight: wide ? 440 : 390,
        hideInactive,
        coordinatorLabel,
      }),
    [derived, svgWidth, wide, hideInactive, coordinatorLabel],
  );

  const mentionGraph = useMemo(
    () =>
      buildMentionGraph(snapshot, {
        width: svgWidth,
        height: mentionsHeight,
        hideInactive,
        expandAll,
        upToSeq: posts.length > 0 ? effectiveSeq : undefined,
      }),
    [snapshot, svgWidth, mentionsHeight, hideInactive, expandAll, posts.length, effectiveSeq],
  );

  const selectedMember: SwarmMemberAtSeq | undefined = useMemo(
    () =>
      (selectedName ? derived.memberByName.get(selectedName) : undefined) ??
      (frame.speaker ? derived.memberByName.get(frame.speaker) : undefined) ??
      derived.members[0],
    [selectedName, derived, frame.speaker],
  );

  const selectedLatestPost = useMemo(() => {
    if (!selectedMember) return undefined;
    const bounded = posts.filter((p) => p.seq <= effectiveSeq);
    return latestMemberPost(bounded, selectedMember);
  }, [posts, effectiveSeq, selectedMember]);

  const localizedMemberState = useCallback(
    (member: SwarmMemberAtSeq) => {
      if (member.role === "coordinator") {
        return pick({ zh: "协调者", en: "Coordinator", ja: "統括" });
      }
      if (member.retired) return pick({ zh: "已结束", en: "Retired", ja: "終了" });
      if (member.done) return pick({ zh: "已完成", en: "Done", ja: "完了" });
      if (member.active) return pick({ zh: "工作中", en: "Working", ja: "作業中" });
      if (member.state === "stopped") return pick({ zh: "已停止", en: "Stopped", ja: "停止" });
      return pick({ zh: "待命中", en: "Waiting", ja: "待機中" });
    },
    [pick],
  );

  const stepBy = useCallback(
    (delta: number) => {
      if (posts.length === 0) return;
      haptics.selection();
      setPlaying(false);
      const currentIdx = Math.max(
        0,
        posts.findIndex((p) => p.seq >= effectiveSeq),
      );
      const nextIdx = Math.max(0, Math.min(posts.length - 1, currentIdx + delta));
      const nextSeq = posts[nextIdx]!.seq;
      setPlaybackSeq(nextSeq);
      setLivePinned(nextIdx === posts.length - 1);
    },
    [posts, effectiveSeq],
  );

  const togglePlay = useCallback(() => {
    if (posts.length === 0) return;
    haptics.selection();
    if (playing) {
      setPlaying(false);
      return;
    }
    if (effectiveSeq >= maxSeq) {
      setPlaybackSeq(posts[0]!.seq);
      setLivePinned(false);
    }
    setPlaying(true);
  }, [playing, posts, effectiveSeq, maxSeq]);

  const snapLive = useCallback(() => {
    haptics.selection();
    setPlaying(false);
    setLivePinned(true);
    setPlaybackSeq(maxSeq);
  }, [maxSeq]);

  // Draggable scrubber track (`1..N`)
  const trackWidthRef = useRef(1);
  const postsRef = useRef(posts);
  postsRef.current = posts;
  const seekAtRatio = useCallback((ratio: number) => {
    const list = postsRef.current;
    if (list.length === 0) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    const idx = Math.round(clamped * (list.length - 1));
    const seq = list[idx]!.seq;
    setPlaying(false);
    setPlaybackSeq(seq);
    setLivePinned(idx === list.length - 1);
  }, []);

  const scrubberResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (evt) => {
          seekAtRatio(evt.nativeEvent.locationX / Math.max(1, trackWidthRef.current));
        },
        onPanResponderMove: (evt) => {
          seekAtRatio(evt.nativeEvent.locationX / Math.max(1, trackWidthRef.current));
        },
      }),
    [seekAtRatio],
  );

  const progressRatio = useMemo(() => {
    if (posts.length <= 1) return 1;
    const idx = posts.findIndex((p) => p.seq >= effectiveSeq);
    if (idx < 0) return 1;
    return idx / (posts.length - 1);
  }, [posts, effectiveSeq]);

  const memberDotSvgColor = (member: SwarmMemberAtSeq) => {
    if (member.retired || !member.appeared) return svgTheme.tertiary;
    if (member.done && !member.active) return svgTheme.ok;
    if (member.active) return svgTheme.accent;
    if (member.state === "stopped") return svgTheme.tertiary;
    return svgTheme.waiting;
  };

  const memberDotThemeColor = (member: SwarmMemberAtSeq) => {
    if (member.retired) return colors.tertiaryLabel;
    if (member.done && !member.active) return colors.ok;
    if (member.active) return colors.running;
    if (member.state === "stopped") return colors.tertiaryLabel;
    return colors.waiting;
  };

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 10,
          paddingBottom: 16,
          gap: 12,
          ...(wide ? { width: "100%", maxWidth: 960, alignSelf: "center" } : null),
        }}
      >
        {/* Compact single-row inline graph controls (NOT a second tab bar) */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Pressable
            onPress={() => {
              haptics.selection();
              setGraphMode((mode) => (mode === "hive" ? "mentions" : "hive"));
            }}
            accessibilityRole="button"
            accessibilityLabel={
              graphMode === "hive"
                ? pick({ zh: "切换到提及关系网", en: "Switch to Mentions network", ja: "メンション関係図に切替" })
                : pick({ zh: "切换到蜂巢图", en: "Switch to Hive view", ja: "ハニカム図に切替" })
            }
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 32,
              paddingHorizontal: 11,
              borderRadius: radius.control,
              borderCurve: "continuous",
              backgroundColor: colors.card,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.separator,
              opacity: pressed ? 0.65 : 1,
            })}
          >
            <Icon
              sf={graphMode === "hive" ? "hexagon" : "point.3.connected.trianglepath.dotted"}
              md={graphMode === "hive" ? "hexagon" : "hub"}
              size={13}
              color={colors.accent}
            />
            <Text style={[type.caption, { color: colors.label, fontWeight: "600" }]}>
              {graphMode === "hive"
                ? pick({ zh: "蜂巢视图", en: "Hive", ja: "ハニカム" })
                : pick({ zh: "提及关系网", en: "Mentions", ja: "メンション" })}
            </Text>
            <Icon sf="arrow.left.arrow.right" md="swap_horiz" size={11} color={colors.tertiaryLabel} />
          </Pressable>

          <Pressable
            onPress={() => {
              haptics.selection();
              setHideInactive((v) => !v);
            }}
            accessibilityRole="switch"
            accessibilityState={{ checked: hideInactive }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              height: 32,
              paddingHorizontal: 10,
              borderRadius: radius.control,
              borderCurve: "continuous",
              backgroundColor: hideInactive ? colors.accentSoft : colors.fill,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon sf={hideInactive ? "eye.slash" : "eye"} md={hideInactive ? "visibility_off" : "visibility"} size={12} color={hideInactive ? colors.accent : colors.secondaryLabel} />
            <Text style={[type.caption, { color: hideInactive ? colors.accent : colors.secondaryLabel, fontWeight: "600" }]}>
              {pick({ zh: "隐藏非活跃", en: "Hide inactive", ja: "非アクティブを隠す" })}
            </Text>
          </Pressable>

          {graphMode === "mentions" ? (
            <Pressable
              onPress={() => {
                haptics.selection();
                setExpandAll((v) => !v);
              }}
              accessibilityRole="switch"
              accessibilityState={{ checked: expandAll }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                height: 32,
                paddingHorizontal: 10,
                borderRadius: radius.control,
                borderCurve: "continuous",
                backgroundColor: expandAll ? colors.accentSoft : colors.fill,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Icon sf="person.3" md="groups" size={12} color={expandAll ? colors.accent : colors.secondaryLabel} />
              <Text style={[type.caption, { color: expandAll ? colors.accent : colors.secondaryLabel, fontWeight: "600" }]}>
                {pick({ zh: "展开 @all", en: "Expand @all", ja: "@all を展開" })}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Pure SVG Canvas */}
        <View
          onLayout={(event) => {
            const nextW = Math.round(event.nativeEvent.layout.width);
            if (nextW > 0) setCanvasWidth((prev) => (prev === nextW ? prev : nextW));
          }}
          style={{
            backgroundColor: colors.card,
            borderRadius: radius.card,
            borderCurve: "continuous",
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.separator,
            overflow: "hidden",
            alignItems: "center",
            justifyContent: "center",
            minHeight: graphMode === "hive" ? hiveLayout.height : mentionsHeight,
          }}
        >
          {graphMode === "hive" ? (
            hiveLayout.cells.length === 0 ? (
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {pick({ zh: "暂无可显示的成员", en: "No members to display", ja: "表示できるメンバーがいません" })}
              </Text>
            ) : (
              <Svg
                width={hiveLayout.width}
                height={hiveLayout.height}
                viewBox={`0 0 ${hiveLayout.width} ${hiveLayout.height}`}
              >
                {hiveLayout.cells.map((cell) => {
                  if (cell.kind === "coordinator") {
                    const coordName = cell.coordinator?.name;
                    const isSpeaker = Boolean(coordName && frame.speaker === coordName);
                    const isSelected = Boolean(coordName && selectedMember?.name === coordName);
                    const stroke = isSpeaker || isSelected ? svgTheme.accent : svgTheme.strokeMuted;
                    const badgeR = Math.max(9, Math.min(13, cell.radius * 0.21));
                    return (
                      <G
                        key={cell.id}
                        onPress={() => {
                          if (!coordName) return;
                          haptics.selection();
                          setSelectedName(coordName);
                        }}
                      >
                        <Polygon
                          points={cell.points}
                          fill={isSpeaker ? svgTheme.hexActiveFill : svgTheme.hexFill}
                          stroke={stroke}
                          strokeWidth={isSpeaker || isSelected ? 2 : 1.2}
                        />
                        <Circle
                          cx={cell.cx}
                          cy={cell.cy - cell.radius * 0.24}
                          r={badgeR}
                          fill={svgTheme.accent}
                          opacity={0.16}
                        />
                        <SvgText
                          x={cell.cx}
                          y={cell.cy - cell.radius * 0.24 + 3.5}
                          fill={svgTheme.accent}
                          fontSize={Math.max(9, badgeR * 0.85)}
                          fontWeight="700"
                          textAnchor="middle"
                        >
                          C
                        </SvgText>
                        <SvgText
                          x={cell.cx}
                          y={cell.cy + cell.radius * 0.18}
                          fill={svgTheme.label}
                          fontSize={cell.titleFontSize}
                          fontWeight="700"
                          textAnchor="middle"
                        >
                          {cell.titleDisplay}
                        </SvgText>
                        <SvgText
                          x={cell.cx}
                          y={cell.cy + cell.radius * 0.44}
                          fill={svgTheme.secondary}
                          fontSize={Math.max(8, cell.titleFontSize - 1)}
                          fontWeight="600"
                          textAnchor="middle"
                        >
                          {cell.subtitle}
                        </SvgText>
                      </G>
                    );
                  }

                  const fill =
                    cell.status === "complete"
                      ? svgTheme.hexOkFill
                      : cell.status === "active"
                        ? svgTheme.hexActiveFill
                        : svgTheme.hexFill;
                  const stroke =
                    cell.status === "complete"
                      ? svgTheme.ok
                      : cell.status === "active"
                        ? svgTheme.accent
                        : svgTheme.strokeMuted;
                  const titleY = cell.cy - cell.radius * 0.52;
                  const subtitleY = cell.cy - cell.radius * 0.3;

                  return (
                    <G key={cell.id}>
                      <Polygon
                        points={cell.points}
                        fill={fill}
                        stroke={stroke}
                        strokeWidth={cell.status === "pending" ? 1 : 1.4}
                      />
                      <SvgText
                        x={cell.cx}
                        y={titleY}
                        fill={svgTheme.label}
                        fontSize={cell.titleFontSize}
                        fontWeight="700"
                        textAnchor="middle"
                      >
                        {cell.titleDisplay}
                      </SvgText>
                      <SvgText
                        x={cell.cx}
                        y={subtitleY}
                        fill={cell.status === "complete" ? svgTheme.ok : svgTheme.secondary}
                        fontSize={Math.max(7.5, cell.titleFontSize - 1.2)}
                        fontWeight="600"
                        textAnchor="middle"
                      >
                        {cell.subtitle}
                      </SvgText>

                      {cell.members.map((slot) => {
                        const isSpeaker = frame.speaker === slot.member.name;
                        const isMentioned =
                          frame.mentions.has(slot.member.name) ||
                          (frame.mentions.has("all") && frame.speaker !== slot.member.name && !slot.member.retired);
                        const isSelected = selectedMember?.name === slot.member.name;
                        const dotFill = memberDotSvgColor(slot.member);
                        const dimmed = (slot.member.retired || !slot.member.appeared) && !isSpeaker;
                        const nodeStroke = isSpeaker || isSelected
                          ? svgTheme.accent
                          : isMentioned
                            ? svgTheme.waiting
                            : svgTheme.strokeMuted;

                        return (
                          <G
                            key={slot.member.name}
                            opacity={dimmed ? 0.52 : 1}
                            onPress={() => {
                              haptics.selection();
                              setSelectedName(slot.member.name);
                            }}
                          >
                            <Circle
                              cx={slot.x}
                              cy={slot.y}
                              r={slot.nodeRadius}
                              fill={svgTheme.bg}
                              stroke={nodeStroke}
                              strokeWidth={isSpeaker || isSelected ? 1.8 : isMentioned ? 1.4 : 1}
                            />
                            <SvgText
                              x={slot.x}
                              y={slot.y + slot.nodeRadius * 0.38}
                              fill={svgTheme.label}
                              fontSize={Math.max(7, slot.nodeRadius * 1.1)}
                              fontWeight="700"
                              textAnchor="middle"
                            >
                              {slot.member.name.slice(0, 1).toUpperCase()}
                            </SvgText>
                            <Circle
                              cx={slot.x + slot.nodeRadius * 0.72}
                              cy={slot.y - slot.nodeRadius * 0.72}
                              r={2.4}
                              fill={dotFill}
                            />
                            <SvgText
                              x={slot.x}
                              y={slot.labelY}
                              fill={isSpeaker || isSelected ? svgTheme.accent : svgTheme.secondary}
                              fontSize={slot.labelFontSize}
                              fontWeight={isSpeaker || isSelected ? "700" : "500"}
                              textAnchor="middle"
                            >
                              {slot.shortLabel}
                            </SvgText>
                          </G>
                        );
                      })}

                      {cell.overflowCount > 0 ? (
                        <SvgText
                          x={cell.cx}
                          y={cell.cy + cell.radius * 0.8}
                          fill={svgTheme.tertiary}
                          fontSize={7.5}
                          fontWeight="600"
                          textAnchor="middle"
                        >
                          +{cell.overflowCount}
                        </SvgText>
                      ) : null}
                    </G>
                  );
                })}
              </Svg>
            )
          ) : mentionGraph.nodes.length === 0 ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
              {pick({ zh: "暂无提及关系", en: "No mention relations yet", ja: "メンション関係はまだありません" })}
            </Text>
          ) : (
            <View style={{ width: "100%", alignItems: "center" }}>
              <Svg width={mentionGraph.width} height={mentionGraph.height} viewBox={`0 0 ${mentionGraph.width} ${mentionGraph.height}`}>
                <Defs>
                  <Marker id="arrow-muted" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
                    <Path d="M 0 1 L 7 4 L 0 7 z" fill={svgTheme.edge} />
                  </Marker>
                  <Marker id="arrow-active" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                    <Path d="M 0 1 L 7 4 L 0 7 z" fill={svgTheme.accent} />
                  </Marker>
                  <Marker id="arrow-all" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
                    <Path d="M 0 1 L 7 4 L 0 7 z" fill={svgTheme.waiting} />
                  </Marker>
                </Defs>

                {mentionGraph.edges.map((edge) => {
                  const strokeColor = edge.activeAtSeq
                    ? svgTheme.accent
                    : edge.viaAll
                      ? svgTheme.edgeMuted
                      : svgTheme.edge;
                  const markerEnd = edge.activeAtSeq
                    ? "url(#arrow-active)"
                    : edge.viaAll
                      ? "url(#arrow-all)"
                      : "url(#arrow-muted)";
                  const showBadge = edge.count > 1 || edge.viaAll;
                  const badgeW = edge.count >= 10 ? 20 : 16;
                  const badgeH = 14;

                  return (
                    <G key={edge.key}>
                      <Path
                        d={edge.path}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={edge.activeAtSeq ? Math.max(2, edge.strokeWidth) : edge.strokeWidth}
                        strokeDasharray={edge.viaAll ? "4 3" : undefined}
                        markerEnd={markerEnd}
                      />
                      {showBadge ? (
                        <G>
                          <Rect
                            x={edge.labelX - badgeW / 2}
                            y={edge.labelY - badgeH / 2}
                            width={badgeW}
                            height={badgeH}
                            rx={edge.viaAll ? 4 : 7}
                            fill={edge.viaAll ? svgTheme.hexRetiredFill : svgTheme.bg}
                            stroke={
                              edge.activeAtSeq
                                ? svgTheme.accent
                                : edge.viaAll
                                  ? svgTheme.waiting
                                  : svgTheme.strokeMuted
                            }
                            strokeWidth={1}
                            strokeDasharray={edge.viaAll ? "2.5 2" : undefined}
                          />
                          <SvgText
                            x={edge.labelX}
                            y={edge.labelY + 3}
                            fill={
                              edge.activeAtSeq
                                ? svgTheme.accent
                                : edge.viaAll
                                  ? svgTheme.waiting
                                  : svgTheme.secondary
                            }
                            fontSize={8}
                            fontWeight="700"
                            textAnchor="middle"
                          >
                            {edge.count}
                          </SvgText>
                        </G>
                      ) : null}
                    </G>
                  );
                })}

                {mentionGraph.nodes.map((node) => {
                  const isSpeaker = frame.speaker === node.member.name;
                  const isSelected = selectedMember?.name === node.member.name;
                  const dimmed = node.member.retired && !isSpeaker;
                  const left = node.x - node.width / 2;
                  const top = node.y - node.height / 2;
                  const stroke = isSpeaker || isSelected
                    ? svgTheme.accent
                    : node.member.retired
                      ? svgTheme.strokeMuted
                      : svgTheme.secondary;
                  const dotFill = memberDotSvgColor(node.member);

                  return (
                    <G
                      key={node.member.name}
                      opacity={dimmed ? 0.56 : 1}
                      onPress={() => {
                        haptics.selection();
                        setSelectedName(node.member.name);
                      }}
                    >
                      <Rect
                        x={left}
                        y={top}
                        width={node.width}
                        height={node.height}
                        rx={node.height / 2}
                        fill={isSpeaker ? svgTheme.hexActiveFill : svgTheme.hexFill}
                        stroke={stroke}
                        strokeWidth={isSpeaker || isSelected ? 1.8 : 1}
                        strokeDasharray={node.member.retired ? "3 2" : undefined}
                      />
                      <Circle cx={left + 9} cy={node.y} r={3} fill={dotFill} />
                      <SvgText
                        x={left + 16}
                        y={node.y + node.fontSize * 0.34}
                        fill={svgTheme.label}
                        fontSize={node.fontSize}
                        fontWeight={node.member.role === "coordinator" || isSpeaker ? "700" : "600"}
                        textAnchor="start"
                      >
                        {node.label}
                      </SvgText>
                    </G>
                  );
                })}
              </Svg>

              {mentionGraph.allMentionCount > 0 ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 14,
                    paddingVertical: 7,
                    paddingHorizontal: 12,
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: colors.separator,
                    width: "100%",
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <View style={{ width: 14, height: 1.5, backgroundColor: colors.secondaryLabel }} />
                    <Text style={[type.caption2, { color: colors.secondaryLabel }]}>
                      {pick({ zh: "直接提及", en: "Direct", ja: "直接メンション" })}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <View
                      style={{
                        width: 14,
                        height: 0,
                        borderTopWidth: 1.5,
                        borderStyle: "dashed",
                        borderColor: colors.waiting,
                      }}
                    />
                    <Text style={[type.caption2, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
                      {pick({
                        zh: `@all 广播 (${mentionGraph.allMentionCount})`,
                        en: `via @all (${mentionGraph.allMentionCount})`,
                        ja: `@all 経由 (${mentionGraph.allMentionCount})`,
                      })}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>
          )}
        </View>

        {/* Selected Node Compact Inspector Card */}
        {selectedMember ? (
          <View
            style={{
              backgroundColor: colors.card,
              borderRadius: radius.card,
              borderCurve: "continuous",
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.separator,
              padding: 13,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <StatusDot color={memberDotThemeColor(selectedMember)} />
              <Text numberOfLines={1} style={[type.subhead, { flex: 1, color: colors.label, fontWeight: "600" }]}>
                @{selectedMember.name}
              </Text>
              <Text style={[type.caption2, { color: memberDotThemeColor(selectedMember), fontWeight: "600" }]}>
                {localizedMemberState(selectedMember)}
              </Text>
              {selectedMember.model ? (
                <Text numberOfLines={1} style={[type.caption2, { color: colors.tertiaryLabel, fontFamily: mono, maxWidth: 110 }]}>
                  {selectedMember.model}
                </Text>
              ) : null}
              {selectedMember.toolCallId ? (
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    router.push({ pathname: "/session/[id]/agent/[call]", params: { id: sessionId, call: selectedMember.toolCallId! } });
                  }}
                  accessibilityRole="button"
                  hitSlop={6}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 3,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: radius.chip,
                    backgroundColor: colors.accentSoft,
                    opacity: pressed ? 0.6 : 1,
                  })}
                >
                  <Text style={[type.caption, { color: colors.accent, fontWeight: "600" }]}>
                    {pick({ zh: "详情", en: "Detail", ja: "詳細" })}
                  </Text>
                  <Icon sf="chevron.right" md="chevron_right" size={10} color={colors.accent} />
                </Pressable>
              ) : null}
            </View>
            {selectedMember.currentActivity || selectedMember.task ? (
              <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
                {selectedMember.currentActivity || selectedMember.task}
              </Text>
            ) : null}
            {selectedLatestPost ? (
              <Text numberOfLines={2} style={[type.caption, { color: colors.tertiaryLabel }]}>
                #{selectedLatestPost.seq} · {selectedLatestPost.text}
              </Text>
            ) : null}
          </View>
        ) : null}
      </ScrollView>

      {/* Docked Bottom Timeline Playback Bar (1..N scrubber, Play/Pause, Step, ● Live snap) */}
      <View
        style={{
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: colors.separator,
          backgroundColor: colors.card,
          paddingHorizontal: 16,
          paddingTop: 10,
          paddingBottom: Math.max(12, bottomInset + 8),
          gap: 8,
        }}
      >
        <View style={wide ? { width: "100%", maxWidth: 960, alignSelf: "center", gap: 8 } : { gap: 8 }}>
          {/* Current beat summary */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={[type.caption, { fontFamily: mono, color: colors.label, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>
              {posts.length > 0 ? `#${frame.seq} / ${frame.total}` : "0 / 0"}
            </Text>
            <Text numberOfLines={1} style={[type.caption, { flex: 1, color: colors.secondaryLabel }]}>
              {frame.currentPost
                ? `@${frame.currentPost.agent}: ${frame.currentPost.text.replace(/\s+/g, " ")}`
                : pick({ zh: "等待时间轴记录…", en: "Waiting for timeline events…", ja: "タイムラインを待機中…" })}
            </Text>
          </View>

          {/* Scrubber slider: all child views have pointerEvents="none" so locationX always stays relative to the outer track */}
          <View
            collapsable={false}
            {...scrubberResponder.panHandlers}
            onLayout={(e) => {
              trackWidthRef.current = Math.max(1, e.nativeEvent.layout.width);
            }}
            accessibilityRole="adjustable"
            accessibilityLabel={pick({ zh: "时间轴回放进度", en: "Timeline playback scrubber", ja: "タイムライン再生位置" })}
            style={{ height: 24, justifyContent: "center" }}
          >
            <View pointerEvents="none" style={{ height: 4, borderRadius: 2, backgroundColor: colors.fill, overflow: "hidden" }}>
              <View
                pointerEvents="none"
                style={{
                  width: `${Math.round(progressRatio * 100)}%`,
                  height: 4,
                  borderRadius: 2,
                  backgroundColor: colors.accent,
                }}
              />
            </View>
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: `${Math.round(progressRatio * 100)}%`,
                marginLeft: -7,
                width: 14,
                height: 14,
                borderRadius: 7,
                backgroundColor: colors.accentFill,
                borderWidth: 2,
                borderColor: colors.card,
              }}
            />
          </View>

          {/* Transport controls: Step Back, Play/Pause, Step Forward, ● Live */}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                disabled={posts.length === 0 || effectiveSeq <= minSeq}
                onPress={() => stepBy(-1)}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "上一步", en: "Previous step", ja: "前へ" })}
                hitSlop={6}
                style={({ pressed }) => ({
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  backgroundColor: colors.fill,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: posts.length === 0 || effectiveSeq <= minSeq ? 0.35 : pressed ? 0.6 : 1,
                })}
              >
                <Icon sf="backward.frame.fill" md="skip_previous" size={14} color={colors.label} />
              </Pressable>

              <Pressable
                disabled={posts.length === 0}
                onPress={togglePlay}
                accessibilityRole="button"
                accessibilityLabel={playing ? pick({ zh: "暂停回放", en: "Pause playback", ja: "一時停止" }) : pick({ zh: "播放时间轴", en: "Play timeline", ja: "再生" })}
                hitSlop={6}
                style={({ pressed }) => ({
                  width: 38,
                  height: 34,
                  borderRadius: 17,
                  backgroundColor: colors.accentFill,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: posts.length === 0 ? 0.35 : pressed ? 0.6 : 1,
                })}
              >
                <Icon sf={playing ? "pause.fill" : "play.fill"} md={playing ? "pause" : "play_arrow"} size={14} color={colors.onAccent} />
              </Pressable>

              <Pressable
                disabled={posts.length === 0 || effectiveSeq >= maxSeq}
                onPress={() => stepBy(1)}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "下一步", en: "Next step", ja: "次へ" })}
                hitSlop={6}
                style={({ pressed }) => ({
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  backgroundColor: colors.fill,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: posts.length === 0 || effectiveSeq >= maxSeq ? 0.35 : pressed ? 0.6 : 1,
                })}
              >
                <Icon sf="forward.frame.fill" md="skip_next" size={14} color={colors.label} />
              </Pressable>
            </View>

            <Pressable
              onPress={snapLive}
              accessibilityRole="button"
              accessibilityState={{ selected: livePinned }}
              accessibilityLabel={pick({ zh: "吸附到最新实时状态", en: "Snap to live", ja: "ライブに同期" })}
              hitSlop={6}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                height: 32,
                paddingHorizontal: 11,
                borderRadius: 16,
                backgroundColor: livePinned ? colors.accentSoft : colors.fill,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <StatusDot color={livePinned && snapshot.live ? colors.running : colors.tertiaryLabel} />
              <Text style={[type.caption, { color: livePinned ? colors.accent : colors.secondaryLabel, fontWeight: "600" }]}>
                {snapshot.live ? "Live" : pick({ zh: "最新", en: "Latest", ja: "最新" })}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </View>
  );
}
