import { needsAttention, sessionTitle } from "@/lib/describe";
import { LegendList } from "@legendapp/list/react-native";
import type { ClientState, Locale } from "@linkshell/client-core";
import type { SessionSummary, TerminalInfo } from "@linkshell/wire";
import { router, Stack } from "expo-router";
import { useHeaderHeight, useIsFocused } from "expo-router/react-navigation";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Platform, Pressable, ScrollView, StyleSheet, useColorScheme, View } from "react-native";
import ReanimatedSwipeable, { type SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { Icon } from "@/components/icon";
import { AppMenu } from "@/components/app-menu";
import { AttentionIsland } from "@/components/attention-island";
import { isHostLowBattery } from "@/components/computer-metrics";
import { ConnectionBanner } from "@/components/connection-banner";
import { NeedCard } from "@/components/need-card";
import { SectionHeader } from "@/components/section-header";
import { SessionAvatar, SessionRow, positionOf, type RowPosition } from "@/components/session-row";
import { TerminalRow } from "@/components/terminal-row";
import { searchWords, sessionMatches, terminalMatches } from "@/lib/search";
import { terminalState, useTerminals } from "@/lib/terminals";
import { EmptyState, LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { BranchTag } from "@/components/branch-tag";
import { branchOf, useGitInfo } from "@/lib/worktree";
import { LinkDot, StatusDot, sessionDot } from "@/components/status";
import { useActions, useClient, useConnection, useConnectionSettling, useConnectionStatus, useHasComputer } from "@/lib/client";
import { reconnectRelays } from "@/lib/computers";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { Welcome } from "@/components/welcome";
import { haptics } from "@/lib/haptics";
import { buildHomeProjectGroups, type HomeSortMode } from "@/lib/home-sort";
import { setHomeSortMode, toggleProjectGroupFolded, useHomeSortMode, useProjectGroupFolds } from "@/lib/home-sort-store";
import { useLocale } from "@/lib/locale";
import { useMachineMetrics } from "@/lib/machine-metrics";
import { AnimatedChevron } from "@/lib/motion";
import { toggleArchived } from "@/lib/session-actions";
import { showToast } from "@/lib/toast";
import {
  buildLiveActivityPayload,
  homeListLiveSignature,
  isSessionSnoozed,
  mergeLiveViewsIntoSessions,
  toggleSessionPinned,
  usePinnedSessionIds,
  useSnoozedSessions,
  type HomeFilterMode,
} from "@/lib/session-attention";
import { useNow } from "@/lib/use-now";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { useFloatingTabInset, useHideFloatingTabs } from "@/components/floating-tabs";
import { PadPaneGlide, PadPaneResizer, PadSidebarHeader, usePadTerminalTabs, usePadToolWidth } from "@/components/pad";
import { useContentWidth } from "@/lib/content-width";
import { NEW_SESSION } from "@/components/new-session-action";
import { PageSearch, StatusBarFade } from "@/components/page-header";
import { SessionContent } from "./session-screen";
import { MountedMotionPane, type PaneFrame } from "@/components/mounted-motion-pane";
import { useLayoutGeometry } from "@/lib/use-layout-geometry";
import { homeSplitMetrics, workspaceLayout } from "@/lib/workspace-layout";
import { hasSideToolbar, homeNavigationLayout, homeUsesInlineControls } from "@/lib/home-layout";
import { useNavChrome } from "@/lib/use-nav-chrome";
import { SessionFoldLayoutContext } from "@/lib/session-fold-layout";
import { baseName } from "@/lib/format";
import { Glass } from "@/components/glass";
import { barsNeedMaterial } from "@/lib/bar-material";
import { LayoutProbe } from "../../modules/link-layout";
import { AdaptivePage, ConsumedTopInset, usePageInsets } from "@/components/adaptive-page";
import { HeaderActions, type HeaderAction } from "@/components/header-actions";
import { SessionTools, type Panel } from "@/components/session-workspace";

type Item =
  | {
      type: "header";
      key: string;
      title: string;
      count?: number;
      warn?: boolean;
    }
  | {
      type: "project-header";
      key: string;
      groupKey: string;
      name: string;
      cwd: string;
      generated: boolean;
      count: number;
      runningCount: number;
      errorCount: number;
      collapsed: boolean;
    }
  | { type: "need"; key: string; session: SessionSummary }
  | {
      type: "row";
      key: string;
      session: SessionSummary;
      position: RowPosition;
      showProject?: boolean;
    }
  | { type: "terminal"; key: string; terminal: TerminalInfo; position: RowPosition; showProject?: boolean };

type Entry = { kind: "session"; session: SessionSummary; at: number } | { kind: "terminal"; terminal: TerminalInfo; at: number };

function rowOf(entry: Entry, position: RowPosition, prefix: string, showProject = true): Item {
  return entry.kind === "session"
    ? { type: "row", key: `${prefix}-${entry.session.id}`, session: entry.session, position, showProject }
    : { type: "terminal", key: `${prefix}-t-${entry.terminal.id}`, terminal: entry.terminal, position, showProject };
}

const newest = (a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt;

const DAY = 86_400_000;

function startOfDay(now: number): number {
  const today = new Date(now);
  return new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
}

function dayBucket(ts: number, todayStart: number, locale: Locale): string {
  if (ts >= todayStart) return locale === "zh" ? "今天" : locale === "ja" ? "今日" : "Today";
  if (ts >= todayStart - DAY) return locale === "zh" ? "昨天" : locale === "ja" ? "昨日" : "Yesterday";
  if (ts >= todayStart - 6 * DAY) return locale === "zh" ? "近 7 天" : locale === "ja" ? "直近 7 日間" : "Last 7 Days";
  return locale === "zh" ? "更早" : locale === "ja" ? "それ以前" : "Earlier";
}

function sectionWords(locale: Locale) {
  if (locale === "ja") {
    return {
      need: "確認待ち",
      fail: "エラー",
      run: "実行中",
      pin: "ピン留め",
      term: "ターミナル",
      snooze: "あとで",
      found: "検索結果",
      archived: "アーカイブ済み",
    };
  }
  if (locale === "en") {
    return {
      need: "Needs Attention",
      fail: "Errors",
      run: "Running",
      pin: "Pinned",
      term: "Terminals",
      snooze: "Snoozed",
      found: "Found",
      archived: "Archived",
    };
  }
  return {
    need: "等你处理",
    fail: "出错",
    run: "运行中",
    pin: "已置顶",
    term: "终端",
    snooze: "稍后处理",
    found: "找到",
    archived: "已归档",
  };
}

function buildItems(
  sessions: SessionSummary[],
  terminals: TerminalInfo[],
  now: number,
  locale: Locale,
  options: {
    pinnedIds?: string[];
    snoozedMap?: Record<string, number>;
    filter?: HomeFilterMode;
    sortMode?: HomeSortMode;
    foldedGroups?: Readonly<Record<string, boolean>>;
  } = {},
): {
  items: Item[];
  waiting: number;
  running: number;
  failed: number;
  pinnedCount: number;
  snoozedCount: number;
} {
  const copy = sectionWords(locale);
  const pinnedSet = new Set(options.pinnedIds ?? []);
  const snoozedMap = options.snoozedMap ?? {};
  const filter = options.filter ?? "all";
  const sortMode = options.sortMode ?? "recent";
  const foldedGroups = options.foldedGroups ?? {};

  const liveAll = sessions.filter((s) => !s.archived);
  const snoozedSessions = liveAll.filter((s) => isSessionSnoozed(s, now, snoozedMap)).sort(newest);
  const live = liveAll.filter((s) => !isSessionSnoozed(s, now, snoozedMap));

  const waiting = live.filter((s) => needsAttention(s)).sort(newest);
  const failed = live.filter((s) => !needsAttention(s) && s.state === "error").sort(newest);
  const busyTerminals = terminals.filter((t) => terminalState(t).busy);
  const busyTerminalIds = new Set(busyTerminals.map((t) => t.id));
  const running: Entry[] = [
    ...live
      .filter((s) => s.state === "running" && !needsAttention(s))
      .map((session): Entry => ({ kind: "session", session, at: session.updatedAt })),
    ...busyTerminals.map((terminal): Entry => ({ kind: "terminal", terminal, at: terminal.activeAt })),
  ].sort((a, b) => b.at - a.at);

  const pinned = live
    .filter((s) => !needsAttention(s) && s.state !== "running" && s.state !== "error" && pinnedSet.has(s.id))
    .sort(newest);

  const recent: Entry[] = [
    ...live
      .filter((s) => !needsAttention(s) && s.state !== "running" && s.state !== "error" && !pinnedSet.has(s.id))
      .map((session): Entry => ({ kind: "session", session, at: session.updatedAt })),
    ...terminals.filter((t) => !busyTerminalIds.has(t.id)).map((terminal): Entry => ({ kind: "terminal", terminal, at: terminal.activeAt })),
  ].sort((a, b) => b.at - a.at);

  const items: Item[] = [];

  if (filter === "attention") {
    if (waiting.length) {
      items.push({ type: "header", key: "h-need", title: copy.need });
      for (const session of waiting) items.push({ type: "need", key: `n-${session.id}`, session });
    }
    if (failed.length) {
      items.push({ type: "header", key: "h-fail", title: copy.fail, count: failed.length, warn: true });
      failed.forEach((session, index) => items.push({ type: "row", key: `err-${session.id}`, session, position: positionOf(index, failed.length) }));
    }
  } else if (filter === "running") {
    if (running.length) {
      items.push({ type: "header", key: "h-run", title: copy.run, count: running.length });
      running.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, running.length), "r")));
    }
  } else if (filter === "pinned") {
    const allPinned = liveAll.filter((s) => pinnedSet.has(s.id)).sort(newest);
    if (allPinned.length) {
      items.push({ type: "header", key: "h-pin", title: copy.pin, count: allPinned.length });
      allPinned.forEach((session, index) => items.push({ type: "row", key: `pin-${session.id}`, session, position: positionOf(index, allPinned.length) }));
    }
  } else if (filter === "terminals") {
    const sortedTerminals = [...terminals].sort((a, b) => b.activeAt - a.activeAt);
    if (sortedTerminals.length) {
      items.push({ type: "header", key: "h-term", title: copy.term, count: sortedTerminals.length });
      sortedTerminals.forEach((terminal, index) =>
        items.push({ type: "terminal", key: `term-${terminal.id}`, terminal, position: positionOf(index, sortedTerminals.length) }),
      );
    }
  } else if (filter === "snoozed") {
    if (snoozedSessions.length) {
      items.push({ type: "header", key: "h-snooze", title: copy.snooze, count: snoozedSessions.length });
      snoozedSessions.forEach((session, index) =>
        items.push({ type: "row", key: `snz-${session.id}`, session, position: positionOf(index, snoozedSessions.length) }),
      );
    }
  } else {
    if (waiting.length) {
      items.push({ type: "header", key: "h-need", title: copy.need });
      for (const session of waiting) items.push({ type: "need", key: `n-${session.id}`, session });
    }
    if (failed.length) {
      items.push({ type: "header", key: "h-fail", title: copy.fail, count: failed.length, warn: true });
      failed.forEach((session, index) =>
        items.push({ type: "row", key: `err-${session.id}`, session, position: positionOf(index, failed.length), showProject: true }),
      );
    }
    if (sortMode === "project") {
      if (pinned.length) {
        items.push({ type: "header", key: "h-pin", title: copy.pin, count: pinned.length });
        pinned.forEach((session, index) =>
          items.push({ type: "row", key: `pin-${session.id}`, session, position: positionOf(index, pinned.length), showProject: true }),
        );
      }
      // Keep the full By Project tree intact regardless of top Attention / Failed / Pinned shortcuts.
      const groups = buildHomeProjectGroups(live, terminals, pinnedSet);
      for (const group of groups) {
        const collapsed = Boolean(foldedGroups[group.key]);
        items.push({
          type: "project-header",
          key: `pg-${group.key}`,
          groupKey: group.key,
          name: group.name,
          cwd: group.cwd,
          generated: group.generated,
          count: group.entries.length,
          runningCount: group.runningCount,
          errorCount: group.errorCount,
          collapsed,
        });
        if (!collapsed) {
          group.entries.forEach((entry, index) =>
            items.push(rowOf(entry, positionOf(index, group.entries.length), `p-${group.key}`, false)),
          );
        }
      }
    } else {
      if (running.length) {
        items.push({ type: "header", key: "h-run", title: copy.run, count: running.length });
        running.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, running.length), "r", true)));
      }
      if (pinned.length) {
        items.push({ type: "header", key: "h-pin", title: copy.pin, count: pinned.length });
        pinned.forEach((session, index) =>
          items.push({ type: "row", key: `pin-${session.id}`, session, position: positionOf(index, pinned.length), showProject: true }),
        );
      }
      const todayStart = startOfDay(now);
      const buckets = new Map<string, Entry[]>();
      for (const entry of recent) {
        const bucket = dayBucket(entry.at, todayStart, locale);
        let list = buckets.get(bucket);
        if (!list) {
          list = [];
          buckets.set(bucket, list);
        }
        list.push(entry);
      }
      for (const [title, group] of buckets) {
        items.push({ type: "header", key: `h-${title}`, title });
        group.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, group.length), "c", true)));
      }
    }
  }

  return {
    items,
    waiting: waiting.length,
    running: running.length,
    failed: failed.length,
    pinnedCount: liveAll.filter((s) => pinnedSet.has(s.id)).length,
    snoozedCount: snoozedSessions.length,
  };
}

function searchItems(sessions: SessionSummary[], terminals: TerminalInfo[], words: string[], locale: Locale): Item[] {
  const copy = sectionWords(locale);
  const matching = sessions.filter((session) => sessionMatches(session, words));
  const current: Entry[] = [
    ...matching.filter((session) => !session.archived).map((session): Entry => ({ kind: "session", session, at: session.updatedAt })),
    ...terminals.filter((terminal) => terminalMatches(terminal, words)).map((terminal): Entry => ({ kind: "terminal", terminal, at: terminal.activeAt })),
  ].sort((a, b) => b.at - a.at);
  const archived = matching.filter((session) => session.archived).sort(newest);
  const items: Item[] = [];
  if (current.length) {
    items.push({ type: "header", key: "h-found", title: copy.found, count: current.length });
    current.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, current.length), "f")));
  }
  if (archived.length) {
    items.push({ type: "header", key: "h-found-archived", title: copy.archived, count: archived.length });
    archived.forEach((session, index) => items.push({ type: "row", key: `fa-${session.id}`, session, position: positionOf(index, archived.length) }));
  }
  return items;
}

function Summary({ small = false, batteryPercent, lowBattery }: { small?: boolean; batteryPercent?: number | null; lowBattery?: boolean }) {
  const { computer } = useConnection();
  const names = useComputerNames((state) => state.names);
  const name = computerDisplayName(computer, names);
  const status = useConnectionStatus();
  const settling = useConnectionSettling();
  const loaded = useClient((state) => state.sessionsLoaded);
  const quietReady = loaded && settling && status === "connecting";
  const { t } = useLocale();
  return (
    <Pressable
      onPress={() => {
        haptics.selection();
        router.push("/computers");
      }}
      accessibilityRole="button"
      accessibilityLabel={`${name} · ${t("nav.computers")}`}
      hitSlop={6}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 6,
        minHeight: small ? 24 : 28,
        paddingHorizontal: 8,
        paddingVertical: 3,
        marginTop: 2,
        borderRadius: radius.control,
        borderCurve: "continuous",
        backgroundColor: pressed ? colors.fillStrong : colors.fill,
      })}
    >
      <LinkDot health={status === "online" || quietReady ? "online" : status === "connecting" ? "connecting" : "offline"} />
      <Text numberOfLines={1} style={[small ? type.footnote : type.subhead, { color: colors.secondaryLabel, flexShrink: 1 }]}>
        {name}
      </Text>
      {typeof batteryPercent === "number" ? (
        <Text numberOfLines={1} style={[type.caption, { flexShrink: 0, color: lowBattery ? colors.danger : colors.tertiaryLabel, fontVariant: ["tabular-nums"], fontWeight: lowBattery ? "600" : "400" }]}>
          {Math.round(batteryPercent)}%
        </Text>
      ) : null}
      <Icon sf="chevron.up.chevron.down" md="unfold_more" size={11} color={colors.tertiaryLabel} />
    </Pressable>
  );
}

export function HomeScreen() {
  const { computer } = useConnection();
  return (
    <AdaptivePage>
      <HomeWorkspace key={computer.key} />
    </AdaptivePage>
  );
}

function HomeWorkspace() {
  useColorScheme();
  const insets = usePageInsets();
  const systemInsets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const homeFocused = useIsFocused();
  const tabInset = useFloatingTabInset();
  const chrome = useNavChrome();
  const padRail = chrome.padRail;
  const padTabs = chrome.padTabs;
  const window = useWindowDimensions();
  const geometry = useLayoutGeometry();
  const { t } = useLocale();
  const { width, height } = geometry.frame;
  const divisions = geometry.metrics?.divisions ?? [];
  const layout = workspaceLayout(width, window.fontScale, divisions, height);
  const { split, axis } = layout;
  const folded = layout.folded;
  const laptop = folded && axis === "column";
  const sessions = useClient((state) => state.sessions);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailOpened, setDetailOpened] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [laptopListOpen, setLaptopListOpen] = useState(false);
  useEffect(() => {
    // Wait until transient same-orientation metrics settle before clearing tabletop overlay state.
    if (!laptop && !geometry.pending) setLaptopListOpen(false);
  }, [laptop, geometry.pending]);
  const [detailVisited, setDetailVisited] = useState(false);
  const [tool, setTool] = useState<Panel | null>(null);
  const first = useMemo(
    () =>
      Object.values(sessions)
        .filter((session) => !session.archived)
        .sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || b.updatedAt - a.updatedAt)[0],
    [sessions],
  );
  const selected = selectedId && sessions[selectedId] && !sessions[selectedId].archived ? sessions[selectedId] : first;
  const select = useCallback(
    (id: string) => {
      if (!split) {
        router.push({ pathname: "/session/[id]", params: { id } });
        return;
      }
      setSelectedId(id);
      setDetailOpened(true);
      setLaptopListOpen(false);
    },
    [split],
  );
  useEffect(() => {
    if (split && selected) {
      setSelectedId(selected.id);
      setDetailOpened(true);
    } else if (!selected && !split) {
      setDetailOpened(false);
      setTool(null);
    }
  }, [split, selected]);
  const showDetail = !!selected && (split || detailOpened);
  const sideToolbar = Platform.OS === "ios" && !padTabs && hasSideToolbar(systemInsets);
  const compactLandscapeSplit = Platform.OS === "ios" && !padTabs && !sideToolbar && split && !folded && height > 0 && height < 500;
  const hideAndroidTabsForCompactSplit = Platform.OS !== "ios" && split && !folded && height > 0 && height < 500;
  // Hide Android floating tabs when a full-screen detail pane or short phone-landscape split covers the tab.
  useHideFloatingTabs(Platform.OS !== "ios" && homeFocused && showDetail && (!split || hideAndroidTabsForCompactSplit));
  const inlineControls = homeUsesInlineControls(systemInsets, showDetail);
  const effectiveInlineControls = inlineControls || compactLandscapeSplit;
  const navigationLayout = homeNavigationLayout(insets, systemInsets, headerHeight, !effectiveInlineControls);
  useEffect(() => {
    if (showDetail) setDetailVisited(true);
  }, [showDetail]);
  const online = useClient((state) => state.status === "online");
  const duoLandscapeSplit = sideToolbar && split && axis === "row" && !folded;
  const allowEmbeddedTerminal = (padRail || duoLandscapeSplit) && split && axis === "row";
  const activeTool: Panel | null =
    tool === null ? null : !allowEmbeddedTerminal && (tool === "terminal" || tool === "files") ? null : tool;
  useEffect(() => {
    if (!allowEmbeddedTerminal && (tool === "terminal" || tool === "files")) {
      setTool(null);
    }
  }, [allowEmbeddedTerminal, tool]);
  const showTools = !!selected && activeTool !== null;
  const splitMetrics = homeSplitMetrics({
    width,
    fontScale: window.fontScale,
    split,
    folded,
    axis,
    before: layout.before,
    after: layout.after,
    sidebarCollapsed,
    showTools,
    showDetail,
    hasSelection: !!selected,
    laptopListOpen,
  });
  const { threePane, showSidebar, sidebarWidth, toolWidth: defaultToolWidth } = splitMetrics;
  const gap = split ? (folded ? layout.gap : 12) : 0;
  const allowToolResize = (padRail || duoLandscapeSplit) && split && axis === "row" && !folded;
  const padToolWidth = usePadToolWidth(allowToolResize);
  const leftMargin = duoLandscapeSplit && !showSidebar ? 12 : 0;
  const availableForSplit = Math.max(0, width - (showSidebar ? sidebarWidth + gap : leftMargin) - gap - 12);
  const resolvedTool = padToolWidth.resolve(defaultToolWidth, width, availableForSplit);
  const toolWidth = resolvedTool.width;
  const navigationTop = Platform.OS === "ios" ? (padTabs ? insets.top : navigationLayout.contentTop) : 0;
  const paneTop = split ? (padTabs ? Math.max(8, insets.top + 6) : Math.max(8, navigationTop, insets.top)) : navigationTop;
  const bottom =
    Platform.OS !== "ios"
      ? split
        ? Math.max(12, tabInset)
        : 0
      : laptop
        ? Math.max(12, insets.bottom)
        : padTabs
          ? split
            ? Math.max(10, insets.bottom)
            : 0
          : split
            ? Math.max(12, chrome.bottomInset)
            : 0;
  const foldLayout = useMemo(() => (laptop ? { bottomReserved: bottom } : null), [laptop, bottom]);
  const sidebarTop = Platform.OS === "ios" ? (padTabs ? paneTop : navigationTop) : split ? insets.top : 0;
  const padEmpty = Platform.OS === "ios" && Platform.isPad && split && !folded && !showDetail;
  const activeSidebarWidth = padEmpty ? width : sidebarWidth;
  const sidebar: PaneFrame =
    axis === "column"
      ? { left: 0, top: sidebarTop, width, height: showSidebar ? Math.max(0, layout.before - sidebarTop) : 0 }
      : { left: 0, top: sidebarTop, width: showSidebar ? (split ? activeSidebarWidth : width) : 0, height: Math.max(0, height - sidebarTop) };
  const detailVisible = showDetail && (split || !showTools);
  const detailLeft =
    folded && axis === "row" && !showSidebar && !showTools
      ? layout.before + layout.gap
      : showSidebar && split && axis === "row"
        ? sidebarWidth + gap
        : leftMargin;
  // In tabletop/laptop mode, keep the detail pane cleanly below the horizontal hinge
  // so chat messages and the composer never straddle the crease or sit under top overlays.
  const laptopDetailTop = Math.max(paneTop, layout.before + layout.gap);
  const detail: PaneFrame = laptop
    ? { left: 0, top: laptopDetailTop, width, height: Math.max(0, height - laptopDetailTop - bottom) }
    : {
        left: detailLeft,
        top: paneTop,
        width: detailVisible ? Math.max(0, width - detailLeft - (showTools && split ? toolWidth + gap + 12 : split ? 12 : 0)) : 0,
        height: Math.max(0, height - paneTop - bottom),
      };
  const tools: PaneFrame =
    split && axis === "column"
      ? { left: 0, top: paneTop, width, height: showTools ? Math.max(0, layout.before - paneTop) : 0 }
      : {
          left: showTools ? (split ? width - toolWidth - 12 : 0) : width,
          top: split ? paneTop : Math.max(navigationTop, insets.top),
          width: showTools ? toolWidth : 0,
          height: Math.max(0, height - (split ? paneTop : Math.max(navigationTop, insets.top)) - bottom),
        };
  const toggleSidebar = useCallback(() => {
    if (laptop) {
      setLaptopListOpen((value) => !value);
      setTool(null);
    } else if (!split) {
      setDetailOpened(false);
      setTool(null);
    } else if (!threePane && showTools) {
      setTool(null);
      setSidebarCollapsed(false);
    } else setSidebarCollapsed((value) => !value);
  }, [laptop, split, threePane, showTools]);
  const collapseSidebar = useCallback(() => {
    if (!threePane) setSidebarCollapsed(true);
  }, [threePane]);
  const showPanel = useCallback((panel: Panel) => {
    setLaptopListOpen(false);
    setTool(panel);
  }, []);
  const padTerminals = usePadTerminalTabs({
    enabled: allowEmbeddedTerminal,
    threePane,
    selected,
    onShowPanel: showPanel,
    onCollapseSidebar: collapseSidebar,
  });
  const openTool = useCallback(
    (panel: Panel) => {
      if (allowEmbeddedTerminal && !threePane && !showTools) setSidebarCollapsed(true);
      showPanel(panel);
    },
    [allowEmbeddedTerminal, threePane, showTools, showPanel],
  );
  const openFiles = useCallback(() => openTool("files"), [openTool]);
  const toggleTool = useCallback(
    (panel: Panel) => {
      setLaptopListOpen(false);
      if (activeTool === panel) {
        setTool(null);
      } else {
        if (allowEmbeddedTerminal && !threePane && !showTools) setSidebarCollapsed(true);
        setTool(panel);
      }
    },
    [allowEmbeddedTerminal, threePane, showTools, activeTool],
  );
  const closeTool = useCallback(() => {
    setTool(null);
  }, []);
  const dismissDetail = useCallback(() => {
    setTool(null);
    setSelectedId(null);
    if (!split) setDetailOpened(false);
  }, [split]);
  useEffect(() => {
    if (Platform.OS !== "android" || !homeFocused) return;
    if (!showTools && !(!split && showDetail) && !(laptop && laptopListOpen)) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (showTools) {
        closeTool();
        return true;
      }
      if (laptop && laptopListOpen) {
        setLaptopListOpen(false);
        return true;
      }
      if (!split && showDetail) {
        setDetailOpened(false);
        setTool(null);
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, [homeFocused, showTools, split, showDetail, laptop, laptopListOpen, closeTool]);
  const detailTopInset = Math.max(0, insets.top - detail.top);
  const safeTool: Panel = activeTool ?? "changes";
  const showUnifiedPaneHeader = (padTabs || compactLandscapeSplit) && (!folded || axis === "row");
  const showPaneHeader = Platform.OS === "ios" && !showUnifiedPaneHeader && split && (!folded || axis === "row");
  const sessionTools: HeaderAction[] = showPaneHeader
    ? [{ ...NEW_SESSION, kind: "button" }]
    : [
        { ...NEW_SESSION, kind: "button" },
        ...(["changes", "preview"] as const).map(
          (panel): HeaderAction => ({
            kind: "button",
            key: panel,
            icon: panel === "changes" ? { sf: "plus.forwardslash.minus", md: "difference" } : { sf: "globe", md: "language" },
            label: panel === "changes" ? t("nav.changes") : t("nav.ports"),
            onPress: () => toggleTool(panel),
          }),
        ),
      ];
  const paneHeader = useMemo(
    () =>
      showUnifiedPaneHeader
        ? {
            sidebarVisible: showSidebar,
            showBack: !split,
            onToggleSidebar: toggleSidebar,
            tool: activeTool,
            onToggleTool: toggleTool,
            ...(allowEmbeddedTerminal ? { onOpenTerminal: padTerminals.openTerminal, onOpenFiles: openFiles } : {}),
          }
        : undefined,
    [showUnifiedPaneHeader, showSidebar, split, toggleSidebar, activeTool, toggleTool, allowEmbeddedTerminal, padTerminals.openTerminal, openFiles],
  );
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      {Platform.OS === "ios" ? (
        <>
          <Stack.Screen
            options={{
              title: "",
              headerTitle: undefined,
              headerShown: !padTabs && !effectiveInlineControls,
              headerLargeTitleEnabled: false,
              headerTransparent: navigationLayout.headerTransparent,
              headerShadowVisible: false,
              headerStyle: { backgroundColor: colors.background as string },
            }}
          />
          {!padTabs && !compactLandscapeSplit && showDetail ? (
            <Stack.Toolbar placement="left">
              <Stack.Toolbar.Button icon={split ? "sidebar.left" : "chevron.left"} accessibilityLabel={t("nav.sessions")} onPress={toggleSidebar}>
                {t("nav.sessions")}
              </Stack.Toolbar.Button>
            </Stack.Toolbar>
          ) : null}
          {!padTabs && !showDetail && !effectiveInlineControls ? <HeaderActions actions={[{ ...NEW_SESSION, kind: "button" }]} /> : null}
        </>
      ) : null}
      <View onLayout={geometry.onLayout} style={{ flex: 1, overflow: "hidden" }}>
        <LayoutProbe onMetrics={geometry.onMetrics} revision={geometry.revision} />
        <MountedMotionPane
          frame={sidebar}
          visible={showSidebar}
          fixedWidth={split && axis === "row" ? activeSidebarWidth : width}
          style={{ zIndex: laptop ? 1 : 0 }}
        >
          <ConsumedTopInset height={sidebar.top}>
            {padTabs ? (
              <PadPaneGlide enabled={padRail} triggerKey={showSidebar ? 1 : 0} active={showSidebar} offsetX={-18}>
                <HomeList
                  onSelect={select}
                  selectedId={showDetail ? selected?.id : undefined}
                  compact={split}
                  inlineControls={effectiveInlineControls}
                  allowEmbeddedTerminal={allowEmbeddedTerminal}
                />
              </PadPaneGlide>
            ) : (
              <HomeList
                onSelect={select}
                selectedId={showDetail ? selected?.id : undefined}
                compact={split}
                inlineControls={effectiveInlineControls}
                allowEmbeddedTerminal={allowEmbeddedTerminal}
              />
            )}
          </ConsumedTopInset>
        </MountedMotionPane>
        <MountedMotionPane
          frame={detail}
          visible={detailVisible}
          fixedWidth={detail.width > 0 ? detail.width : undefined}
          style={{
            borderRadius: split ? radius.panel : 0,
            borderCurve: "continuous",
            backgroundColor: colors.plain,
            borderWidth: split ? StyleSheet.hairlineWidth : 0,
            borderColor: colors.separator,
          }}
        >
          <ConsumedTopInset height={detail.top}>
          <SessionFoldLayoutContext value={foldLayout}>
            {selected && (showDetail || detailVisited) ? (
              <>
                {showPaneHeader ? (
                  <WorkspacePaneHeader
                    session={selected}
                    online={online}
                    tool={activeTool}
                    onToggleTool={toggleTool}
                    onOpenTerminal={allowEmbeddedTerminal ? padTerminals.openTerminal : undefined}
                  />
                ) : null}
                {Platform.OS !== "ios" ? (
                  <View
                    style={{
                      paddingTop: hideAndroidTabsForCompactSplit
                        ? Math.max(6, detailTopInset + 2)
                        : split
                          ? Math.max(14, detailTopInset + 4)
                          : detailTopInset + 12,
                      paddingBottom: hideAndroidTabsForCompactSplit ? 6 : 14,
                      paddingHorizontal: 18,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                      borderBottomWidth: 0.5,
                      borderBottomColor: colors.separator,
                    }}
                  >
                    {!split ? (
                      <Pressable
                        onPress={toggleSidebar}
                        accessibilityRole="button"
                        accessibilityLabel={t("nav.sessions")}
                        hitSlop={8}
                        style={{ width: 32, height: 40, alignItems: "center", justifyContent: "center" }}
                      >
                        <Icon sf="chevron.left" md="arrow_back" size={20} color={colors.accent} />
                      </Pressable>
                    ) : null}
                    {split ? (
                      <Pressable
                        onPress={toggleSidebar}
                        accessibilityRole="button"
                        accessibilityLabel={t("nav.sessions")}
                        accessibilityState={{ expanded: showSidebar }}
                        hitSlop={6}
                        style={{ width: 36, height: 40, alignItems: "center", justifyContent: "center" }}
                      >
                        <Icon sf="sidebar.left" md="view_sidebar" size={20} color={colors.secondaryLabel} />
                      </Pressable>
                    ) : null}
                    <SessionAvatar session={selected} size={34} />
                    {/* A floor for the title: on a fold half the two labelled pills left it nothing in ja. */}
                    <View style={{ flex: 1, minWidth: 96, gap: 3 }}>
                      <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>
                        {sessionTitle(selected)}
                      </Text>
                      <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel }]}>
                        {baseName(selected.cwd)}
                      </Text>
                    </View>
                    {(["changes", "preview"] as const).map((panel) => (
                      <Pressable
                        key={panel}
                        onPress={() => toggleTool(panel)}
                        accessibilityRole="button"
                        accessibilityState={{ selected: activeTool === panel }}
                        accessibilityLabel={panel === "changes" ? t("nav.changes") : t("nav.ports")}
                        hitSlop={4}
                        style={{ flexShrink: 1 }}
                      >
                        <Glass interactive style={{ flexShrink: 1, minHeight: 40, paddingHorizontal: 11, paddingVertical: 6, borderRadius: 20, alignItems: "center", justifyContent: "center" }}>
                          <Text numberOfLines={1} style={[type.caption, { color: colors.accent, fontWeight: "600" }]}>
                            {panel === "changes" ? t("nav.changes") : t("ports.openPreview")}
                          </Text>
                        </Glass>
                      </Pressable>
                    ))}
                  </View>
                ) : null}
                <SessionContent
                  key={selected.id}
                  sessionId={selected.id}
                  embedded
                  consumedBottomInset={padTabs && !padRail ? Math.max(bottom, insets.bottom, systemInsets.bottom) : bottom}
                  navigation={Platform.OS === "ios" && showDetail && !showUnifiedPaneHeader && !compactLandscapeSplit}
                  navigationTitle={split ? "" : undefined}
                  toolbarActions={split ? sessionTools : []}
                  suppressChangesAction={showPaneHeader}
                  paneHeader={paneHeader}
                  onOpenPanel={openTool}
                  onOpenTerminal={allowEmbeddedTerminal ? padTerminals.openTerminal : undefined}
                  onOpenFiles={allowEmbeddedTerminal ? openFiles : undefined}
                  onDismiss={dismissDetail}
                  panelsBeside={split}
                />
              </>
            ) : null}
          </SessionFoldLayoutContext>
          </ConsumedTopInset>
        </MountedMotionPane>
        {allowToolResize && showTools && detailVisible ? (
          <PadPaneResizer
            left={tools.left - gap / 2 - 12}
            top={tools.top}
            height={tools.height}
            toolWidth={toolWidth}
            minToolWidth={resolvedTool.min}
            maxToolWidth={resolvedTool.max}
            workspaceWidth={width}
            onCommit={padToolWidth.commit}
            onReset={padToolWidth.reset}
          />
        ) : null}
        <MountedMotionPane
          frame={tools}
          visible={showTools}
          fixedWidth={split && axis === "column" ? width : toolWidth}
          style={{
            zIndex: laptop ? 2 : 0,
            borderRadius: split ? radius.panel : 0,
            borderCurve: "continuous",
            backgroundColor: colors.plain,
            borderWidth: split ? StyleSheet.hairlineWidth : 0,
            borderColor: colors.separator,
          }}
        >
          <ConsumedTopInset height={tools.top}>
            {selected ? (
              padTabs ? (
                <PadPaneGlide enabled={padRail} triggerKey={showTools ? 1 : 0} active={showTools} offsetX={28}>
                  <SessionTools
                    key={selected.id}
                    sessionId={selected.id}
                    panel={safeTool}
                    onPanel={showPanel}
                    onClose={closeTool}
                    active={showTools}
                    allowTerminal={allowEmbeddedTerminal}
                    allowFiles={allowEmbeddedTerminal}
                    terminalId={padTerminals.terminalIdFor(selected.id)}
                    availableTerminals={padTerminals.availableTerminals}
                    onTerminalChange={(nextId) => padTerminals.setTerminalForSession(selected.id, nextId)}
                    onSelectTerminal={padTerminals.selectTerminal}
                    onCloseTerminal={padTerminals.closeTerminal}
                    onCreateTerminal={() => padTerminals.createTerminal(selected.id, selected.cwd)}
                  />
                </PadPaneGlide>
              ) : (
                <SessionTools
                  key={selected.id}
                  sessionId={selected.id}
                  panel={safeTool}
                  onPanel={showPanel}
                  onClose={closeTool}
                  active={showTools}
                  allowTerminal={allowEmbeddedTerminal}
                  allowFiles={allowEmbeddedTerminal}
                  terminalId={padTerminals.terminalIdFor(selected.id)}
                  availableTerminals={padTerminals.availableTerminals}
                  onTerminalChange={(nextId) => padTerminals.setTerminalForSession(selected.id, nextId)}
                  onSelectTerminal={padTerminals.selectTerminal}
                  onCloseTerminal={padTerminals.closeTerminal}
                  onCreateTerminal={() => padTerminals.createTerminal(selected.id, selected.cwd)}
                />
              )
            ) : null}
          </ConsumedTopInset>
        </MountedMotionPane>
      </View>
      {/* Before iOS 26 nothing backs the clock on a page without a bar: the projects page's fade. */}
      {Platform.OS === "ios" && !padTabs && effectiveInlineControls && barsNeedMaterial() ? <StatusBarFade /> : null}
    </View>
  );
}

function WorkspacePaneHeader({
  session,
  online,
  tool,
  onToggleTool,
  onOpenTerminal,
}: {
  session: SessionSummary;
  online: boolean;
  tool: Panel | null;
  onToggleTool: (panel: Panel) => void;
  onOpenTerminal?: () => void;
}) {
  const { t, pick } = useLocale();
  const contentWidth = useContentWidth();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const headerWidth = measuredWidth ?? (contentWidth > 0 ? contentWidth : null);
  const compactScreenAction = headerWidth !== null && headerWidth < 500;
  const showBranch = headerWidth === null || headerWidth >= 360;
  const git = useGitInfo(session.cwd);
  const branch = branchOf(git) ?? session.worktree?.branch;
  const dot = sessionDot(session);
  return (
    <View
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.width);
        if (next > 0) setMeasuredWidth((prev) => (prev === next ? prev : next));
      }}
      style={{
        minHeight: onOpenTerminal ? 46 : 52,
        paddingHorizontal: onOpenTerminal ? 12 : 14,
        paddingVertical: onOpenTerminal ? 5 : 8,
        flexDirection: "row",
        alignItems: "center",
        gap: onOpenTerminal ? 8 : 10,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.separator,
      }}
    >
      <SessionAvatar session={session} size={onOpenTerminal ? 26 : 28} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
          {sessionTitle(session)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {dot.marked ? <StatusDot color={dot.color} /> : null}
          <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, flexShrink: 1 }]}>
            {baseName(session.cwd)}
          </Text>
          {branch && showBranch ? <BranchTag branch={branch} max={18} own={!!session.worktree} /> : null}
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
        {online ? (
          compactScreenAction ? (
            <Pressable
              onPress={() => {
                haptics.selection();
                router.push("/screen");
              }}
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "打开远程屏幕", en: "Remote screen", ja: "リモート画面" })}
              hitSlop={4}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: radius.control,
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? colors.fill : "transparent",
              })}
            >
              <Icon sf="display" md="desktop_windows" size={15} color={colors.secondaryLabel} />
            </Pressable>
          ) : (
            <Pressable
              onPress={() => {
                haptics.selection();
                router.push("/screen");
              }}
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "打开远程屏幕", en: "Remote screen", ja: "リモート画面" })}
              hitSlop={4}
              style={({ pressed }) => ({
                minHeight: 34,
                paddingHorizontal: 10,
                borderRadius: radius.control,
                borderCurve: "continuous",
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                backgroundColor: pressed ? colors.fillStrong : colors.fill,
              })}
            >
              <Icon sf="display" md="desktop_windows" size={14} color={colors.label} />
              <Text style={[type.caption, { color: colors.label, fontWeight: "600" }]}>{t("nav.screen")}</Text>
            </Pressable>
          )
        ) : null}
        {(["changes", "preview"] as const).map((panel) => {
          const active = tool === panel;
          return (
            <Pressable
              key={panel}
              onPress={() => {
                haptics.selection();
                onToggleTool(panel);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={panel === "changes" ? t("nav.changes") : t("nav.ports")}
              hitSlop={4}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: radius.control,
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: active ? colors.accentSoft : pressed ? colors.fill : "transparent",
              })}
            >
              <Icon
                sf={panel === "changes" ? "plus.forwardslash.minus" : "globe"}
                md={panel === "changes" ? "difference" : "language"}
                size={15}
                color={active ? colors.accent : colors.secondaryLabel}
              />
            </Pressable>
          );
        })}
        {onOpenTerminal ? (
          <Pressable
            onPress={() => {
              haptics.selection();
              if (tool === "terminal") onToggleTool("terminal");
              else onOpenTerminal();
            }}
            accessibilityRole="button"
            accessibilityState={{ selected: tool === "terminal" }}
            accessibilityLabel={t("nav.terminals")}
            hitSlop={4}
            style={({ pressed }) => ({
              width: 34,
              height: 34,
              borderRadius: radius.control,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: tool === "terminal" ? colors.accentSoft : pressed ? colors.fill : "transparent",
            })}
          >
            <Icon
              sf="terminal"
              md="terminal"
              size={15}
              color={tool === "terminal" ? colors.accent : colors.secondaryLabel}
            />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const SwipeableSessionRow = memo(function SwipeableSessionRow({
  session,
  position,
  showProject = true,
  now,
  onSelect,
  selected,
  pinned,
  snoozed,
}: {
  session: SessionSummary;
  position: RowPosition;
  showProject?: boolean;
  now: number;
  onSelect: (id: string) => void;
  selected: boolean;
  pinned: boolean;
  snoozed: boolean;
}) {
  const swipeRef = useRef<SwipeableMethods>(null);
  const actions = useActions();
  const { pick } = useLocale();

  useEffect(() => {
    swipeRef.current?.close();
  }, [session.id]);

  const handlePress = useCallback(() => {
    onSelect(session.id);
  }, [onSelect, session.id]);

  const top = position === "first" || position === "only";
  const bottom = position === "last" || position === "only";
  const leftCorners = {
    borderTopLeftRadius: top ? radius.card : 0,
    borderBottomLeftRadius: bottom ? radius.card : 0,
    borderCurve: "continuous",
  } as const;
  const rightCorners = {
    borderTopRightRadius: top ? radius.card : 0,
    borderBottomRightRadius: bottom ? radius.card : 0,
    borderCurve: "continuous",
  } as const;

  const handlePin = () => {
    haptics.selection();
    const nextPinned = toggleSessionPinned(session.id);
    showToast({
      id: `pin:${session.id}`,
      message: nextPinned
        ? pick({ zh: "已置顶会话", en: "Session pinned", ja: "セッションをピン留めしました" })
        : pick({ zh: "已取消置顶", en: "Session unpinned", ja: "ピン留めを解除しました" }),
      durationMs: 2200,
    });
    swipeRef.current?.close();
  };

  const handleArchive = () => {
    swipeRef.current?.close();
    void toggleArchived(session, actions);
  };

  return (
    <ReanimatedSwipeable
      ref={swipeRef}
      friction={2}
      leftThreshold={40}
      rightThreshold={40}
      overshootLeft={false}
      overshootRight={false}
      dragOffsetFromLeftEdge={16}
      dragOffsetFromRightEdge={16}
      renderLeftActions={() => (
        <Animated.View style={{ width: 84, backgroundColor: colors.accentFill, ...leftCorners }}>
          <Pressable
            onPress={handlePin}
            accessibilityRole="button"
            accessibilityLabel={pinned ? pick({ zh: "取消置顶", en: "Unpin", ja: "ピン解除" }) : pick({ zh: "置顶会话", en: "Pin session", ja: "セッションをピン留め" })}
            style={({ pressed }) => ({ flex: 1, alignItems: "center", justifyContent: "center", gap: 4, opacity: pressed ? 0.6 : 1 })}
          >
            <Icon sf={pinned ? "pin.slash" : "pin.fill"} md="push_pin" size={17} color={colors.onAccent} />
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[type.caption, { color: colors.onAccent, fontWeight: "600", paddingHorizontal: 4 }]}>{pinned ? pick({ zh: "取消置顶", en: "Unpin", ja: "ピン解除" }) : pick({ zh: "置顶", en: "Pin", ja: "ピン留め" })}</Text>
          </Pressable>
        </Animated.View>
      )}
      renderRightActions={() => (
        <Animated.View style={{ width: 84, backgroundColor: colors.fillStrong, ...rightCorners }}>
          <Pressable
            onPress={handleArchive}
            accessibilityRole="button"
            accessibilityLabel={session.archived ? pick({ zh: "取消归档", en: "Unarchive", ja: "アーカイブ解除" }) : pick({ zh: "归档", en: "Archive", ja: "アーカイブ" })}
            style={({ pressed }) => ({ flex: 1, alignItems: "center", justifyContent: "center", gap: 4, opacity: pressed ? 0.6 : 1 })}
          >
            <Icon sf={session.archived ? "tray.and.arrow.up" : "archivebox"} md={session.archived ? "unarchive" : "archive"} size={17} color={colors.label} />
            <Text style={[type.caption, { color: colors.label, fontWeight: "600" }]}>{session.archived ? pick({ zh: "取消归档", en: "Unarchive", ja: "元に戻す" }) : pick({ zh: "归档", en: "Archive", ja: "アーカイブ" })}</Text>
          </Pressable>
        </Animated.View>
      )}
    >
      <SessionRow
        session={session}
        position={position}
        showProject={showProject}
        now={now}
        onPress={handlePress}
        selected={selected}
        pinned={pinned}
        snoozed={snoozed}
      />
    </ReanimatedSwipeable>
  );
});

function HomeList({
  onSelect,
  selectedId,
  compact,
  inlineControls,
  allowEmbeddedTerminal,
}: {
  onSelect: (id: string) => void;
  selectedId?: string;
  compact: boolean;
  inlineControls: boolean;
  allowEmbeddedTerminal: boolean;
}) {
  const scheme = useColorScheme();
  const focused = useIsFocused();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const insets = usePageInsets();
  const chrome = useNavChrome();
  const padRail = chrome.padRail;
  const { locale, t, pick } = useLocale();
  const frozenSessionsRef = useRef<ClientState["sessions"] | null>(null);
  const sessionsById = useClient((state) => {
    if (focusedRef.current || frozenSessionsRef.current === null) {
      frozenSessionsRef.current = state.sessions;
    }
    return frozenSessionsRef.current;
  });
  const { computer, link } = useConnection();
  const names = useComputerNames((state) => state.names);
  const online = useClient((state) => state.status === "online");
  const loaded = useClient((state) => state.sessionsLoaded);
  const sessionsNextBefore = useClient((state) => state.sessionsNextBefore);
  const error = useClient((state) => state.sessionsError);
  const connectionStatus = useConnectionStatus();
  const settling = useConnectionSettling();
  const offline = unreachable(connectionStatus);
  const hasComputer = useHasComputer();
  const { refresh, loadMoreSessions } = useActions();
  const { metrics } = useMachineMetrics();
  const power = metrics?.power;
  const lowBattery = isHostLowBattery(power);
  const now = useNow(focused ? 30_000 : null);
  const [refreshing, setRefreshing] = useState(false);
  const loadingMoreRef = useRef(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<HomeFilterMode>("all");
  const words = useMemo(() => searchWords(query), [query]);
  const searching = words.length > 0;

  const pinnedIds = usePinnedSessionIds();
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const snoozedMap = useSnoozedSessions();
  const sortMode = useHomeSortMode();
  const foldedGroups = useProjectGroupFolds();

  const day = new Date(now).toDateString();
  const liveSigRef = useRef<string | null>(null);
  const frozenLiveRef = useRef<{ views: ClientState["views"]; promptProgress: ClientState["promptProgress"] } | null>(null);
  const { views, promptProgress } = useClient((state) => {
    if (!focusedRef.current && frozenLiveRef.current !== null) return frozenLiveRef.current;
    const sig = homeListLiveSignature(state.sessions, state.views, state.promptProgress);
    if (sig === liveSigRef.current && frozenLiveRef.current !== null) return frozenLiveRef.current;
    liveSigRef.current = sig;
    frozenLiveRef.current = { views: state.views, promptProgress: state.promptProgress };
    return frozenLiveRef.current;
  });
  const { terminals } = useTerminals();
  // Match desktop-ui on iPad split: session-scoped terminals stay inside their session's tab pane,
  // while standalone terminals (and all terminals when embedded panes are inactive) remain in the sidebar.
  const sidebarTerminals = useMemo(
    () => (allowEmbeddedTerminal ? terminals.filter((entry) => !entry.sessionId) : terminals),
    [allowEmbeddedTerminal, terminals],
  );

  const frozenAllSessionsRef = useRef<SessionSummary[] | null>(null);
  const allSessions = useMemo(() => {
    if (!focused && frozenAllSessionsRef.current !== null) return frozenAllSessionsRef.current;
    const next = mergeLiveViewsIntoSessions(Object.values(sessionsById), views, promptProgress);
    frozenAllSessionsRef.current = next;
    return next;
  }, [focused, sessionsById, views, promptProgress]);
  const computerName = computerDisplayName(computer, names);

  const frozenLiveActivityRef = useRef<ReturnType<typeof buildLiveActivityPayload> | null>(null);
  const liveActivityPayload = useMemo(() => {
    if (!focused && frozenLiveActivityRef.current !== null) return frozenLiveActivityRef.current;
    const next = buildLiveActivityPayload(computerName, allSessions, terminals, online, views, promptProgress, undefined, locale);
    frozenLiveActivityRef.current = next;
    return next;
  }, [focused, computerName, allSessions, terminals, online, views, promptProgress, locale]);

  const frozenBuiltRef = useRef<ReturnType<typeof buildItems> | null>(null);
  // A snooze ends by the clock, not by anything the computer sends: while one runs, the list follows the clock.
  const snoozeNow = Object.keys(snoozedMap).length > 0 ? now : 0;
  const { items, waiting, running, failed, pinnedCount, snoozedCount } = useMemo(() => {
    if (!focused && frozenBuiltRef.current !== null) return frozenBuiltRef.current;
    const next = buildItems(allSessions, sidebarTerminals, snoozeNow || Date.now(), locale, {
      pinnedIds,
      snoozedMap,
      filter,
      sortMode,
      foldedGroups,
    });
    frozenBuiltRef.current = next;
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `day` invalidates date buckets on midnight rollover.
  }, [focused, allSessions, sidebarTerminals, day, locale, pinnedIds, snoozedMap, filter, sortMode, foldedGroups, snoozeNow]);
  const empty = loaded && Object.keys(sessionsById).length === 0 && sidebarTerminals.length === 0;
  const frozenResultsRef = useRef<Item[] | null>(null);
  const results = useMemo(() => {
    if (!focused && frozenResultsRef.current !== null) return frozenResultsRef.current;
    const next = searching ? searchItems(allSessions, sidebarTerminals, words, locale) : [];
    frozenResultsRef.current = next;
    return next;
  }, [focused, searching, allSessions, sidebarTerminals, words, locale]);

  const filterChips = useMemo(() => {
    const copy = sectionWords(locale);
    const chips: { key: HomeFilterMode; label: string; count?: number }[] = [
      { key: "all", label: t("session.outlineAll") },
    ];
    if (waiting + failed > 0) chips.push({ key: "attention", label: copy.need, count: waiting + failed });
    if (running > 0) chips.push({ key: "running", label: copy.run, count: running });
    if (pinnedCount > 0) chips.push({ key: "pinned", label: copy.pin, count: pinnedCount });
    if (sidebarTerminals.length > 0) chips.push({ key: "terminals", label: copy.term, count: sidebarTerminals.length });
    if (snoozedCount > 0) chips.push({ key: "snoozed", label: copy.snooze, count: snoozedCount });
    return chips;
  }, [locale, t, waiting, failed, running, pinnedCount, sidebarTerminals.length, snoozedCount]);

  useEffect(() => {
    if (filter !== "all" && !filterChips.some((c) => c.key === filter)) {
      setFilter("all");
    }
  }, [filter, filterChips]);

  const onRefresh = useCallback(async () => {
    // Offline, the list call would wait half a minute for the link before failing: reconnect
    // instead (the banner says where that stands) and let go of the spinner.
    if (!online) {
      reconnectRelays({ force: true });
      link.reconnectNow(true);
      return;
    }
    setRefreshing(true);
    await refresh();
    setRefreshing(false);
  }, [refresh, online, link]);

  const onEndReached = useCallback(() => {
    if (!online || !loaded || searching || sessionsNextBefore === undefined || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    void loadMoreSessions().catch(() => undefined).finally(() => {
      loadingMoreRef.current = false;
    });
  }, [online, loaded, searching, sessionsNextBefore, loadMoreSessions]);

  const renderItem = useCallback(
    ({ item }: { item: Item }) => {
      switch (item.type) {
        case "header":
          return <SectionHeader title={item.title} count={item.count} tone={item.warn ? colors.danger : undefined} />;
        case "project-header":
          return (
            <View style={{ flexDirection: "row", alignItems: "center", paddingTop: 16, paddingBottom: 6, paddingHorizontal: 4, gap: 6 }}>
              <Pressable
                onPress={() => {
                  haptics.selection();
                  toggleProjectGroupFolded(item.groupKey);
                }}
                accessibilityRole="button"
                accessibilityState={{ expanded: !item.collapsed }}
                accessibilityLabel={pick({
                  zh: `${item.name}，${item.count} 个会话`,
                  en: `${item.name}, ${item.count} sessions`,
                  ja: `${item.name}、${item.count} 件のセッション`,
                })}
                hitSlop={4}
                style={({ pressed }) => ({
                  flex: 1,
                  minWidth: 0,
                  minHeight: 32,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                <AnimatedChevron open={!item.collapsed} direction="right" size={11} color={colors.tertiaryLabel} />
                {item.runningCount > 0 ? (
                  <StatusDot color={colors.running} />
                ) : item.errorCount > 0 ? (
                  <StatusDot color={colors.danger} />
                ) : (
                  <Icon
                    sf={item.generated ? "bubble.left.and.bubble.right" : "folder"}
                    md={item.generated ? "forum" : "folder"}
                    size={13}
                    color={colors.tertiaryLabel}
                  />
                )}
                <Text numberOfLines={1} style={[type.subhead, { flexShrink: 1, fontWeight: "600", color: colors.secondaryLabel }]}>
                  {item.name}
                </Text>
                <Text style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"], fontWeight: "500" }]}>
                  {item.count}
                </Text>
              </Pressable>
              {!item.generated ? (
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    router.push({ pathname: "/new", params: { cwd: item.cwd } });
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={pick({
                    zh: `在 ${item.name} 新建会话`,
                    en: `New session in ${item.name}`,
                    ja: `${item.name} で新規セッション`,
                  })}
                  hitSlop={8}
                  style={({ pressed }) => ({
                    width: 28,
                    height: 28,
                    borderRadius: radius.chip,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: pressed ? 0.6 : 1,
                  })}
                >
                  <Icon sf="plus" md="add" size={13} color={colors.tertiaryLabel} weight="semibold" />
                </Pressable>
              ) : null}
            </View>
          );
        case "need":
          return (
            <View style={{ paddingBottom: 12 }}>
              <NeedCard session={item.session} now={now} onPress={() => onSelect(item.session.id)} />
            </View>
          );
        case "row":
          return (
            <View style={compact && item.position !== "last" && item.position !== "only" ? { paddingBottom: 8 } : undefined}>
              <SwipeableSessionRow
                session={item.session}
                position={compact ? "only" : item.position}
                showProject={item.showProject}
                now={now}
                onSelect={onSelect}
                selected={selectedId === item.session.id}
                pinned={pinnedSet.has(item.session.id)}
                snoozed={isSessionSnoozed(item.session, now, snoozedMap)}
              />
            </View>
          );
        case "terminal":
          return (
            <View style={compact && item.position !== "last" && item.position !== "only" ? { paddingBottom: 8 } : undefined}>
              <TerminalRow terminal={item.terminal} showProject={item.showProject} position={compact ? "only" : item.position} now={now} />
            </View>
          );
      }
    },
    [now, compact, onSelect, selectedId, pinnedSet, snoozedMap, pick],
  );

  const openHeroFromIsland = useCallback(() => {
    const deep = liveActivityPayload.deepLink ?? "";
    const sessionMatch = /\/session\/([^/?#]+)/.exec(deep);
    if (sessionMatch?.[1]) {
      onSelect(sessionMatch[1]);
      return;
    }
    const termMatch = /\/terminal\/([^/?#]+)/.exec(deep);
    if (termMatch?.[1]) {
      router.push({ pathname: "/terminal/[id]", params: { id: termMatch[1] } });
    }
  }, [liveActivityPayload.deepLink, onSelect]);

  const padCenteredEmpty = Platform.OS === "ios" && Platform.isPad && compact && (!loaded || empty);
  const lowBatteryBanner =
    lowBattery && power?.percent !== null && power?.percent !== undefined ? (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: radius.control,
          borderCurve: "continuous",
          backgroundColor: colors.dangerSoft,
        }}
      >
        <Icon sf="battery.25" md="battery_alert" size={15} color={colors.danger} />
        <Text style={[type.caption, { flex: 1, color: colors.danger, fontWeight: "600" }]}>
          {t("power.lowBatteryWarning", { percent: Math.round(power.percent) })}
        </Text>
      </View>
    ) : null;

  return (
    <>
      <LegendList
        data={connectionStatus === "locked" || !loaded || empty ? [] : searching ? results : items}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.type}
        renderItem={renderItem}
        extraData={`${selectedId ?? ""}:${now}:${filter}:${sortMode}:${Object.keys(foldedGroups).join(",")}:${locale}:${pinnedIds.join(",")}:${Object.keys(snoozedMap).join(",")}:${Platform.OS === "android" ? (scheme ?? "") : ""}`}
        estimatedItemSize={64}
        recycleItems
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: compact ? 12 : 16,
          paddingBottom: 24 + chrome.bottomInset,
          ...(padCenteredEmpty ? { maxWidth: 480, width: "100%", alignSelf: "center" } : {}),
        }}
        style={{ flex: 1, backgroundColor: colors.background }}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onEndReached={onEndReached}
        onEndReachedThreshold={0.4}
        ListHeaderComponent={
          <View>
            {padRail ? (
              <PadSidebarHeader
                summary={<Summary small batteryPercent={power?.onBattery ? power.percent : null} lowBattery={lowBattery} />}
                lowBatteryBanner={lowBatteryBanner}
                query={query}
                onChangeQuery={setQuery}
                searching={searching}
                filter={filter}
                onChangeFilter={setFilter}
                filterChips={filterChips}
                sortMode={sortMode}
                onChangeSortMode={setHomeSortMode}
              />
            ) : (
            <View
              style={{
                paddingTop: (inlineControls ? 8 : 16) + (Platform.OS === "ios" ? 0 : insets.top),
                paddingBottom: 8,
                gap: inlineControls ? 8 : 12,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Summary small={inlineControls} batteryPercent={power?.onBattery ? power.percent : null} lowBattery={lowBattery} />
                </View>
                {loaded && !empty && !searching ? (
                  <AppMenu
                    title={pick({ zh: "会话排序方式", en: "Sort & group sessions", ja: "セッションの並び替え" })}
                    shouldOpenOnLongPress={false}
                    onOpenMenu={() => haptics.selection()}
                    actions={[
                      {
                        id: "project",
                        title: pick({ zh: "按项目分组", en: "Group by Project", ja: "プロジェクト別" }),
                        image: "folder",
                        state: sortMode === "project" ? "on" : "off",
                      },
                      {
                        id: "recent",
                        title: pick({ zh: "按最近活跃时间", en: "Sort by Recent Activity", ja: "最近のアクティビティ順" }),
                        image: "clock",
                        state: sortMode === "recent" ? "on" : "off",
                      },
                    ]}
                    onPressAction={({ nativeEvent }) => setHomeSortMode(nativeEvent.event as HomeSortMode)}
                  >
                    <View
                      accessibilityRole="button"
                      accessibilityLabel={
                        sortMode === "project"
                          ? pick({ zh: "当前：按项目分组，切换排序方式", en: "Grouped by project. Change sort", ja: "プロジェクト別表示。並び替えを変更" })
                          : pick({ zh: "当前：按最近活跃时间，切换排序方式", en: "Sorted by recent activity. Change sort", ja: "最近のアクティビティ順。並び替えを変更" })
                      }
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        minHeight: inlineControls ? 28 : 30,
                        paddingHorizontal: 9,
                        borderRadius: radius.control,
                        borderCurve: "continuous",
                        backgroundColor: colors.fill,
                      }}
                    >
                      <Icon
                        sf={sortMode === "project" ? "folder" : "clock"}
                        md={sortMode === "project" ? "folder_open" : "schedule"}
                        size={12}
                        color={colors.secondaryLabel}
                      />
                      <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontWeight: "600" }]}>
                        {sortMode === "project"
                          ? pick({ zh: "按项目", en: "By Project", ja: "プロジェクト別" })
                          : pick({ zh: "按活跃", en: "Recent", ja: "最近順" })}
                      </Text>
                      <Icon sf="chevron.up.chevron.down" md="unfold_more" size={10} color={colors.tertiaryLabel} />
                    </View>
                  </AppMenu>
                ) : null}
                {Platform.OS !== "ios" && !inlineControls ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("session.new")}
                    onPress={NEW_SESSION.onPress}
                    style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                  >
                    <Icon sf="square.and.pencil" md="edit_square" size={22} color={colors.accent} />
                  </Pressable>
                ) : null}
              </View>
              {lowBatteryBanner}
              {inlineControls || (loaded && !empty) ? (
                <PageSearch value={query} onChangeText={setQuery} placeholder={`${t("common.search")}…`} action={inlineControls ? NEW_SESSION : undefined} />
              ) : null}
              {!searching && filterChips.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={{ gap: 7, paddingHorizontal: 2 }}
                >
                  {filterChips.map((chip) => {
                    const active = filter === chip.key;
                    return (
                      <Pressable
                        key={chip.key}
                        onPress={() => {
                          haptics.selection();
                          setFilter(chip.key);
                        }}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={chip.label}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          height: 32,
                          paddingHorizontal: 12,
                          borderRadius: 16,
                          borderCurve: "continuous",
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: "transparent",
                          backgroundColor: active ? colors.fillStrong : "transparent",
                          opacity: pressed ? 0.6 : 1,
                        })}
                      >
                        <Text
                          style={[
                            type.caption,
                            {
                              color: active ? colors.label : colors.secondaryLabel,
                              fontWeight: active ? "600" : "500",
                            },
                          ]}
                        >
                          {chip.label}
                        </Text>
                        {chip.count !== undefined ? (
                          <View style={{ height: 18, alignItems: "center", justifyContent: "center" }}>
                            <Text style={[type.caption2, { color: colors.secondaryLabel, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>
                              {chip.count}
                            </Text>
                          </View>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}
            </View>
            )}
            {!searching &&
            liveActivityPayload.active &&
            ((liveActivityPayload.phase === "stale" && !settling) ||
              filter === "pinned" ||
              filter === "terminals" ||
              filter === "snoozed") ? (
              <AttentionIsland payload={liveActivityPayload} onOpenHero={openHeroFromIsland} />
            ) : null}
            <ConnectionBanner />
            {loaded && error && online ? (
              // The list on screen is the last one that loaded; say that this refresh didn't.
              <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4, paddingTop: 8 }]}>
                {pick({ zh: "没能刷新会话列表，下拉可重试", en: "Couldn't refresh sessions. Pull down to retry.", ja: "セッションを更新できませんでした。引き下げて再試行してください。" })}
              </Text>
            ) : null}
          </View>
        }
        ListFooterComponent={
          loaded && !empty && !searching ? (
            <Pressable
              onPress={() => router.push("/archived")}
              accessibilityRole="button"
              hitSlop={8}
              style={({ pressed }) => ({ alignSelf: "center", flexDirection: "row", alignItems: "center", gap: 5, paddingVertical: 18, opacity: pressed ? 0.6 : 1 })}
            >
              <Icon sf="archivebox" md="archive" size={13} color={colors.tertiaryLabel} />
              <Text style={[type.footnote, { color: colors.tertiaryLabel }]}>{t("nav.archived")}</Text>
            </Pressable>
          ) : null
        }
        ListEmptyComponent={
          !hasComputer ? (
            <Welcome />
          ) : connectionStatus === "locked" ? (
            // Nothing loads until the password is given: a spinner here would never end.
            <LockedComputer />
          ) : !loaded ? (
            connectionStatus === "connecting" ? (
              <LoadingState label={t("connection.reconnecting")} />
            ) : error ? (
              <EmptyState
                icon={{ sf: "exclamationmark.triangle", md: "warning" }}
                title={pick({ zh: "读取会话失败", en: "Unable to load sessions", ja: "セッションの読み込みに失敗しました" })}
                message={error}
                action={{ title: t("common.retry"), onPress: () => void refresh() }}
              />
            ) : offline ? (
              <WaitingForComputer what={t("nav.sessions")} />
            ) : (
              <LoadingState label={t("common.loading")} />
            )
          ) : searching ? (
            <EmptyState
              icon={{ sf: "magnifyingglass", md: "search" }}
              title={t("session.noMatches")}
              message={pick({
                zh: "可以搜标题、消息、项目、分支和 Agent。",
                en: "Search by session title, prompt, project, branch, or agent.",
                ja: "タイトル、メッセージ、プロジェクト、ブランチ、Agent 名で検索できます。",
              })}
            />
          ) : (
            <EmptyState
              icon={{ sf: "bubble.left.and.text.bubble.right", md: "forum" }}
              title={pick({ zh: "还没有会话", en: "No sessions yet", ja: "セッションがまだありません" })}
              message={pick({
                zh: "在电脑终端里用 linkshell claude 或 linkshell codex 开始，或者直接在这里新建。",
                en: "Start `linkshell claude` or `linkshell codex` on your computer, or create a session right here.",
                ja: "PC ターミナルで linkshell claude / codex を起動するか、ここから新規作成できます。",
              })}
              action={{ title: t("session.new"), onPress: () => router.push("/new") }}
            />
          )
        }
      />
    </>
  );
}
