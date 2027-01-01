import { needsAttention, sessionTitle } from "@/lib/describe";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import type { ClientState, Locale } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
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
import { SessionAvatar, SessionRow, SIDEBAR_ROW_HEIGHT, type RowPosition } from "@/components/session-row";
import { TerminalRow } from "@/components/terminal-row";
import { searchWords } from "@/lib/search";
import { useMultiTerminals, useTerminals } from "@/lib/terminals";
import { EmptyState, LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { BranchTag } from "@/components/branch-tag";
import { branchOf, useGitInfo } from "@/lib/worktree";
import { LinkDot, StatusDot, sessionDot } from "@/components/status";
import {
  useActions,
  useActionsFor,
  useClient,
  useConnection,
  useConnectionSettling,
  useConnectionStatus,
  useHasComputer,
  useRefreshAllComputers,
  useRetainedComputers,
} from "@/lib/client";
import { listComputers, reconnectRelays, useComputers, type Computer } from "@/lib/computers";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { Welcome } from "@/components/welcome";
import { haptics } from "@/lib/haptics";
import {
  buildMultiComputerItems,
  searchMultiComputerItems,
  type ComputerHomeInput,
  type HomeItem,
} from "@/lib/all-computers-home";
import type { HomeSortMode } from "@/lib/home-sort";
import {
  effectiveHomeScope,
  setHomeSortMode,
  toggleComputerGroupFolded,
  toggleProjectGroupFolded,
  useComputerGroupFolds,
  useHomeScope,
  useHomeSortMode,
  useProjectGroupFolds,
} from "@/lib/home-sort-store";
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
import { PadSidebarNavigation } from "@/components/pad/pad-rail-tabs";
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

function Summary({
  small = false,
  batteryPercent,
  lowBattery,
  allScope = false,
  onlineCount = 0,
  totalCount = 0,
  anyConnecting = false,
}: {
  small?: boolean;
  batteryPercent?: number | null;
  lowBattery?: boolean;
  allScope?: boolean;
  onlineCount?: number;
  totalCount?: number;
  anyConnecting?: boolean;
}) {
  const { computer } = useConnection();
  const names = useComputerNames((state) => state.names);
  const name = computerDisplayName(computer, names);
  const status = useConnectionStatus();
  const settling = useConnectionSettling();
  const loaded = useClient((state) => state.sessionsLoaded);
  const quietReady = loaded && settling && status === "connecting";
  const { t, pick } = useLocale();
  const allLabel = pick({ zh: "所有电脑", en: "All computers", ja: "すべての PC" });
  const health = allScope
    ? onlineCount > 0
      ? "online"
      : anyConnecting
        ? "connecting"
        : "offline"
    : status === "online" || quietReady
      ? "online"
      : status === "connecting"
        ? "connecting"
        : "offline";
  const label = allScope ? allLabel : name;
  return (
    <Pressable
      onPress={() => {
        haptics.selection();
        router.push({ pathname: "/computers", params: { allowAll: "1" } });
      }}
      accessibilityRole="button"
      accessibilityLabel={
        allScope
          ? pick({
              zh: `所有电脑，${onlineCount} 台在线，共 ${totalCount} 台`,
              en: `All computers, ${onlineCount} of ${totalCount} online`,
              ja: `すべての PC、${totalCount} 台中 ${onlineCount} 台オンライン`,
            })
          : `${name} · ${t("nav.computers")}`
      }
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
      <LinkDot health={health} />
      <Text numberOfLines={1} style={[small ? type.footnote : type.subhead, { color: colors.secondaryLabel, flexShrink: 1 }]}>
        {label}
      </Text>
      {allScope ? (
        <Text
          numberOfLines={1}
          style={[
            type.caption,
            { flexShrink: 0, color: colors.tertiaryLabel, fontVariant: ["tabular-nums"], fontWeight: "500" },
          ]}
        >
          {onlineCount}/{totalCount}
        </Text>
      ) : typeof batteryPercent === "number" ? (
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
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const computers = useMemo(() => listComputers({ saved, live, lanHosts }), [saved, live, lanHosts]);
  const homeScope = useHomeScope();
  const allScope = effectiveHomeScope(homeScope, computers.length) === "all";
  return (
    <AdaptivePage>
      <HomeWorkspace key={allScope ? "all" : computer.key} allScope={allScope} computers={computers} />
    </AdaptivePage>
  );
}

function HomeWorkspace({ allScope, computers }: { allScope: boolean; computers: readonly Computer[] }) {
  useColorScheme();
  const { computer } = useConnection();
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
    (id: string, targetComputerKey?: string) => {
      if (targetComputerKey && targetComputerKey !== computer.key) {
        useComputers.getState().select(targetComputerKey);
      }
      if (!split) {
        router.push({
          pathname: "/session/[id]",
          params: targetComputerKey ? { id, computerKey: targetComputerKey } : { id },
        });
        return;
      }
      setSelectedId(id);
      setDetailOpened(true);
      setLaptopListOpen(false);
    },
    [split, computer.key],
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
  const { threePane, showSidebar, sidebarWidth: defaultSidebarWidth, toolWidth: defaultToolWidth } = splitMetrics;
  // A physical hinge fixes the divider. Flat windows can borrow space from the detail pane.
  const [preferredSidebarWidth, setPreferredSidebarWidth] = useState<number | null>(null);
  const minSidebarWidth = 240;
  const maxSidebarWidth = Math.min(480, width - 300 - (showTools ? 320 : 0));
  const resizeSidebar = split && axis === "row" && !folded && showSidebar && showDetail && maxSidebarWidth > minSidebarWidth;
  const sidebarWidth = resizeSidebar
    ? Math.max(minSidebarWidth, Math.min(preferredSidebarWidth ?? defaultSidebarWidth, maxSidebarWidth))
    : defaultSidebarWidth;
  const rowSplit = split && axis === "row";
  const allowToolResize = (padRail || duoLandscapeSplit) && split && axis === "row" && !folded;
  const padToolWidth = usePadToolWidth(allowToolResize);
  const availableForSplit = Math.max(0, width - (showSidebar ? sidebarWidth : 0));
  const resolvedTool = padToolWidth.resolve(defaultToolWidth, width, availableForSplit);
  const toolWidth = resolvedTool.width;
  const navigationTop = Platform.OS === "ios" ? (padTabs ? insets.top : navigationLayout.contentTop) : 0;
  const paneTop = laptop ? Math.max(8, navigationTop, insets.top) : split ? Math.max(navigationTop, insets.top) : navigationTop;
  // The pane surface reaches the edges. Reserve system bars inside it, once.
  const bottom = !split ? 0 : laptop
    ? Math.max(12, Platform.OS === "ios" ? insets.bottom : tabInset)
    : padTabs && !padRail ? 0 : Math.max(chrome.bottomInset, insets.bottom, systemInsets.bottom);
  const foldLayout = useMemo(() => (laptop ? { bottomReserved: bottom } : null), [laptop, bottom]);
  const sidebarTop = Platform.OS === "ios" ? (padTabs ? paneTop : navigationTop) : split ? insets.top : 0;
  const padEmpty = Platform.OS === "ios" && Platform.isPad && split && !folded && !showDetail;
  const activeSidebarWidth = padEmpty ? width : sidebarWidth;
  const sideBySide = rowSplit && !padEmpty;
  const sidebar: PaneFrame =
    axis === "column"
      ? { left: 0, top: sidebarTop, width, height: showSidebar ? Math.max(0, layout.before - sidebarTop) : 0 }
      : { left: 0, top: sidebarTop, width: showSidebar ? (split ? activeSidebarWidth : width) : 0, height: Math.max(0, height - sidebarTop) };
  const detailVisible = showDetail && (split || !showTools);
  const detailLeft =
    folded && axis === "row" && !showSidebar && !showTools
      ? layout.before + layout.gap
      : showSidebar && split && axis === "row"
        ? sidebarWidth + (folded ? layout.gap : 0)
        : 0;
  // In tabletop/laptop mode, keep the detail pane cleanly below the horizontal hinge
  // so chat messages and the composer never straddle the crease or sit under top overlays.
  const laptopDetailTop = Math.max(paneTop, layout.before + layout.gap);
  const detail: PaneFrame = laptop
    ? { left: 0, top: laptopDetailTop, width, height: Math.max(0, height - laptopDetailTop - bottom) }
    : {
        left: detailLeft,
        top: rowSplit ? 0 : paneTop,
        width: detailVisible ? Math.max(0, width - detailLeft - (showTools && rowSplit ? toolWidth + (folded ? layout.gap : 0) : 0)) : 0,
        height: rowSplit ? height : Math.max(0, height - paneTop - bottom),
      };
  const tools: PaneFrame =
    split && axis === "column"
      ? { left: 0, top: paneTop, width, height: showTools ? Math.max(0, layout.before - paneTop) : 0 }
      : {
          left: showTools ? (split ? width - toolWidth : 0) : width,
          top: rowSplit ? 0 : Math.max(navigationTop, insets.top),
          width: showTools ? toolWidth : 0,
          height: rowSplit ? height : Math.max(0, height - Math.max(navigationTop, insets.top)),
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
  const detailTopInset = Math.max(0, insets.top - paneTop);
  const paneStyle = rowSplit
    ? { backgroundColor: colors.plain, paddingTop: paneTop, paddingBottom: bottom }
    : {
        backgroundColor: colors.plain,
        borderRadius: laptop ? radius.panel : 0,
        borderCurve: "continuous" as const,
        borderWidth: laptop ? StyleSheet.hairlineWidth : 0,
        borderColor: colors.fill,
      };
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
                  selectedComputerKey={showDetail ? computer.key : undefined}
                  compact={split}
                  sidebar={sideBySide}
                  inlineControls={effectiveInlineControls}
                  allowEmbeddedTerminal={allowEmbeddedTerminal}
                  allScope={allScope}
                  computers={computers}
                />
                {padRail ? <PadSidebarNavigation /> : null}
              </PadPaneGlide>
            ) : (
              <HomeList
                onSelect={select}
                selectedId={showDetail ? selected?.id : undefined}
                selectedComputerKey={showDetail ? computer.key : undefined}
                compact={split}
                sidebar={sideBySide}
                inlineControls={effectiveInlineControls}
                allowEmbeddedTerminal={allowEmbeddedTerminal}
                allScope={allScope}
                computers={computers}
              />
            )}
          </ConsumedTopInset>
        </MountedMotionPane>
        <MountedMotionPane
          frame={detail}
          visible={detailVisible}
          fixedWidth={detail.width > 0 ? detail.width : undefined}
          style={{
            ...paneStyle,
            ...(rowSplit && !folded && showSidebar ? { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.fill } : {}),
          }}
        >
          <ConsumedTopInset height={paneTop}>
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
                      borderBottomColor: colors.fill,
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
                  key={`${computer.key}:${selected.id}`}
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
        {resizeSidebar ? (
          <PadPaneResizer
            side="left"
            left={sidebarWidth - 12}
            top={sidebar.top}
            height={sidebar.height}
            toolWidth={sidebarWidth}
            minToolWidth={minSidebarWidth}
            maxToolWidth={maxSidebarWidth}
            workspaceWidth={width}
            onCommit={(next) => setPreferredSidebarWidth(next)}
            onReset={() => setPreferredSidebarWidth(null)}
          />
        ) : null}
        {allowToolResize && showTools && detailVisible ? (
          <PadPaneResizer
            left={tools.left - 12}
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
            ...paneStyle,
            zIndex: laptop ? 2 : 0,
            ...(rowSplit && !folded && detailVisible ? { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.fill } : {}),
          }}
        >
          <ConsumedTopInset height={rowSplit ? paneTop : tools.top}>
            {selected ? (
              padTabs ? (
                <PadPaneGlide enabled={padRail} triggerKey={showTools ? 1 : 0} active={showTools} offsetX={28}>
                  <SessionTools
                    key={`${computer.key}:${selected.id}`}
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
                  key={`${computer.key}:${selected.id}`}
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
        borderBottomColor: colors.fill,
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
  computerKey,
  computerName,
  position,
  sidebar,
  showProject = true,
  now,
  onSelect,
  selected,
  pinned,
  snoozed,
}: {
  session: SessionSummary;
  computerKey?: string;
  computerName?: string;
  position: RowPosition;
  sidebar: boolean;
  showProject?: boolean;
  now: number;
  onSelect: (id: string, computerKey?: string) => void;
  selected: boolean;
  pinned: boolean;
  snoozed: boolean;
}) {
  const swipeRef = useRef<SwipeableMethods>(null);
  const actions = useActionsFor(computerKey);
  const { pick } = useLocale();

  useEffect(() => {
    swipeRef.current?.close();
  }, [session.id, computerKey]);

  const handlePress = useCallback(() => {
    onSelect(session.id, computerKey);
  }, [onSelect, session.id, computerKey]);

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
        computerKey={computerKey}
        computerName={computerName}
        position={position}
        sidebar={sidebar}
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
  selectedComputerKey,
  compact,
  sidebar,
  inlineControls,
  allowEmbeddedTerminal,
  allScope,
  computers,
}: {
  onSelect: (id: string, computerKey?: string) => void;
  selectedId?: string;
  selectedComputerKey?: string;
  compact: boolean;
  sidebar: boolean;
  inlineControls: boolean;
  allowEmbeddedTerminal: boolean;
  allScope: boolean;
  computers: readonly Computer[];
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
  const refreshAllComputers = useRefreshAllComputers();
  const retained = useRetainedComputers(computers, allScope);
  const multiTerminals = useMultiTerminals(retained.connections, allScope);
  const { metrics } = useMachineMetrics();
  const power = metrics?.power;
  const lowBattery = isHostLowBattery(power);
  const now = useNow(focused ? 30_000 : null);
  const [refreshing, setRefreshing] = useState(false);
  const loadingMoreRef = useRef(false);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const windowWidth = useWindowDimensions().width;
  const narrowHeader = compact || windowWidth < 380;
  const [filter, setFilter] = useState<HomeFilterMode>("all");
  const words = useMemo(() => searchWords(query), [query]);
  const searching = words.length > 0;

  const pinnedIds = usePinnedSessionIds();
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const snoozedMap = useSnoozedSessions();
  const sortMode = useHomeSortMode();
  const foldedGroups = useProjectGroupFolds();
  const foldedComputers = useComputerGroupFolds();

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

  const frozenInputsRef = useRef<ComputerHomeInput[] | null>(null);
  const computerInputs = useMemo<ComputerHomeInput[]>(() => {
    if (!focused && frozenInputsRef.current !== null) return frozenInputsRef.current;
    let next: ComputerHomeInput[];
    if (!allScope) {
      next = [
        {
          computerKey: computer.key,
          computerName,
          online,
          connecting: connectionStatus === "connecting",
          locked: connectionStatus === "locked",
          loaded,
          cached: !online && loaded,
          error,
          sessions: allSessions,
          terminals: sidebarTerminals,
        },
      ];
    } else {
      next = computers.map((entry) => {
        const entryName = computerDisplayName(entry, names);
        const conn = retained.connections[entry.key];
        if (conn) {
          const st = conn.store.getState();
          const compOnline = st.status === "online";
          const compLocked = st.status === "locked";
          const compConnecting = st.status === "connecting" || st.status === "reconnecting";
          const compSessions = compLocked
            ? []
            : mergeLiveViewsIntoSessions(Object.values(st.sessions), st.views, st.promptProgress);
          const rawTerms = compLocked ? [] : (multiTerminals[entry.key]?.terminals ?? []);
          const compTerms = allowEmbeddedTerminal ? rawTerms.filter((t) => !t.sessionId) : rawTerms;
          return {
            computerKey: entry.key,
            computerName: entryName,
            online: compOnline,
            connecting: compConnecting,
            locked: compLocked,
            loaded: st.sessionsLoaded,
            cached: !compOnline && st.sessionsLoaded,
            error: st.sessionsError,
            sessions: compSessions,
            terminals: compTerms,
          };
        }
        const snap = retained.offlineSnapshots[entry.key];
        const compLocked = entry.kind === "relay" && Boolean(entry.machine.locked);
        return {
          computerKey: entry.key,
          computerName: entryName,
          online: false,
          connecting: false,
          locked: compLocked,
          loaded: Boolean(snap),
          cached: Boolean(snap),
          sessions: compLocked ? [] : (snap?.sessions ?? []),
          terminals: [],
        };
      });
    }
    frozenInputsRef.current = next;
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `retained.version` reflects pooled store mutations.
  }, [
    focused,
    allScope,
    computer.key,
    computerName,
    online,
    connectionStatus,
    loaded,
    error,
    allSessions,
    sidebarTerminals,
    computers,
    names,
    retained.connections,
    retained.offlineSnapshots,
    retained.version,
    multiTerminals,
    allowEmbeddedTerminal,
  ]);

  const allOnlineCount = useMemo(
    () => computerInputs.filter((input) => input.online).length,
    [computerInputs],
  );
  const allAnyConnecting = useMemo(
    () => computerInputs.some((input) => input.connecting),
    [computerInputs],
  );
  const allAnyLoaded = useMemo(
    () => computerInputs.some((input) => input.loaded || input.sessions.length > 0 || input.terminals.length > 0),
    [computerInputs],
  );
  const allLocked = useMemo(
    () => computerInputs.length > 0 && computerInputs.every((input) => input.locked),
    [computerInputs],
  );

  const frozenLiveActivityRef = useRef<ReturnType<typeof buildLiveActivityPayload> | null>(null);
  const liveActivityPayload = useMemo(() => {
    if (!focused && frozenLiveActivityRef.current !== null) return frozenLiveActivityRef.current;
    let next: ReturnType<typeof buildLiveActivityPayload>;
    if (!allScope) {
      next = buildLiveActivityPayload(computerName, allSessions, terminals, online, views, promptProgress, undefined, locale);
    } else {
      const heroInput =
        computerInputs.find((input) => input.online && input.sessions.some((s) => !s.archived && needsAttention(s))) ??
        computerInputs.find((input) => input.online && input.sessions.some((s) => !s.archived && s.state === "running")) ??
        computerInputs.find((input) => input.online) ??
        computerInputs[0];
      next = heroInput
        ? buildLiveActivityPayload(
            heroInput.computerName,
            heroInput.sessions,
            heroInput.terminals,
            heroInput.online,
            undefined,
            undefined,
            heroInput.computerKey,
            locale,
          )
        : buildLiveActivityPayload(computerName, [], [], false, undefined, undefined, undefined, locale);
    }
    frozenLiveActivityRef.current = next;
    return next;
  }, [focused, allScope, computerName, allSessions, terminals, online, views, promptProgress, locale, computerInputs]);

  const frozenBuiltRef = useRef<ReturnType<typeof buildMultiComputerItems> | null>(null);
  // A snooze ends by the clock, not by anything the computer sends: while one runs, the list follows the clock.
  const snoozeNow = Object.keys(snoozedMap).length > 0 ? now : 0;
  const { items, waiting, running, failed, pinnedCount, snoozedCount, totalTerminals, totalLiveSessions } = useMemo(() => {
    if (!focused && frozenBuiltRef.current !== null) return frozenBuiltRef.current;
    const next = buildMultiComputerItems(computerInputs, snoozeNow || Date.now(), locale, {
      pinnedIds,
      snoozedMap,
      filter,
      sortMode,
      foldedGroups,
      foldedComputers,
      multiComputer: allScope,
    });
    frozenBuiltRef.current = next;
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `day` invalidates date buckets on midnight rollover.
  }, [focused, computerInputs, day, locale, pinnedIds, snoozedMap, filter, sortMode, foldedGroups, foldedComputers, snoozeNow, allScope]);

  const listLoaded = allScope ? allAnyLoaded || (!allAnyConnecting && computerInputs.length > 0) : loaded;
  const empty = allScope
    ? listLoaded && totalLiveSessions === 0 && totalTerminals === 0 && !computerInputs.some((i) => i.locked)
    : loaded && Object.keys(sessionsById).length === 0 && sidebarTerminals.length === 0;
  const frozenResultsRef = useRef<HomeItem[] | null>(null);
  const results = useMemo(() => {
    if (!focused && frozenResultsRef.current !== null) return frozenResultsRef.current;
    const next = searching ? searchMultiComputerItems(computerInputs, words, locale, allScope) : [];
    frozenResultsRef.current = next;
    return next;
  }, [focused, searching, computerInputs, words, locale, allScope]);

  const filterChips = useMemo(() => {
    const copy = sectionWords(locale);
    const chips: { key: HomeFilterMode; label: string; count?: number }[] = [
      { key: "all", label: t("session.outlineAll") },
    ];
    if (waiting + failed > 0) chips.push({ key: "attention", label: copy.need, count: waiting + failed });
    if (running > 0) chips.push({ key: "running", label: copy.run, count: running });
    if (pinnedCount > 0) chips.push({ key: "pinned", label: copy.pin, count: pinnedCount });
    if (totalTerminals > 0) chips.push({ key: "terminals", label: copy.term, count: totalTerminals });
    if (snoozedCount > 0) chips.push({ key: "snoozed", label: copy.snooze, count: snoozedCount });
    return chips;
  }, [locale, t, waiting, failed, running, pinnedCount, totalTerminals, snoozedCount]);

  useEffect(() => {
    if (filter !== "all" && !filterChips.some((c) => c.key === filter)) {
      setFilter("all");
    }
  }, [filter, filterChips]);

  const onRefresh = useCallback(async () => {
    if (allScope) {
      setRefreshing(true);
      await refreshAllComputers();
      setRefreshing(false);
      return;
    }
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
  }, [allScope, refreshAllComputers, refresh, online, link]);

  const onEndReached = useCallback(() => {
    if (searching || loadingMoreRef.current) return;
    if (allScope) {
      const targets = Object.values(retained.connections).filter(
        (conn) =>
          conn.store.getState().status === "online" &&
          conn.store.getState().sessionsLoaded &&
          conn.store.getState().sessionsNextBefore !== undefined,
      );
      if (targets.length === 0) return;
      loadingMoreRef.current = true;
      void Promise.allSettled(targets.map((conn) => conn.store.getState().loadMoreSessions())).finally(() => {
        loadingMoreRef.current = false;
      });
      return;
    }
    if (!online || !loaded || sessionsNextBefore === undefined) return;
    loadingMoreRef.current = true;
    void loadMoreSessions().catch(() => undefined).finally(() => {
      loadingMoreRef.current = false;
    });
  }, [allScope, retained.connections, online, loaded, searching, sessionsNextBefore, loadMoreSessions]);

  const renderItem = useCallback(
    ({ item }: { item: HomeItem }) => {
      switch (item.type) {
        case "header":
          return <SectionHeader compact={sidebar} title={item.title} count={item.count} tone={item.warn ? colors.danger : undefined} />;
        case "locked-banner":
          return (
            <Pressable
              onPress={() => {
                haptics.selection();
                useComputers.getState().select(item.computerKey);
                router.push("/unlock");
              }}
              accessibilityRole="button"
              accessibilityLabel={pick({
                zh: `${item.computerName} 需要输入访问密码解锁`,
                en: `${item.computerName} is locked. Enter access password`,
                ja: `${item.computerName} はロック中です。パスワードを入力`,
              })}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 7,
                minHeight: 36,
                paddingHorizontal: 12,
                paddingVertical: 7,
                marginTop: 6,
                borderRadius: radius.control,
                borderCurve: "continuous",
                backgroundColor: colors.waitingSoft,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Icon sf="lock.fill" md="lock" size={12} color={colors.waiting} />
              <Text numberOfLines={1} style={[type.footnote, { flex: 1, minWidth: 0, color: colors.waiting, fontWeight: "500" }]}>
                {pick({
                  zh: `${item.computerName} 已锁定 · 输入密码解锁`,
                  en: `${item.computerName} is locked · Unlock`,
                  ja: `${item.computerName} はロック中 · 解除`,
                })}
              </Text>
              <Icon sf="chevron.right" md="chevron_right" size={11} color={colors.waiting} weight="semibold" />
            </Pressable>
          );
        case "computer-header": {
          const statusNote = item.locked
            ? pick({ zh: "需解锁", en: "Locked", ja: "ロック中" })
            : item.online
              ? undefined
              : item.connecting
                ? pick({ zh: "连接中", en: "Connecting", ja: "接続中" })
                : item.cached
                  ? pick({ zh: "离线 · 缓存", en: "Offline · Cached", ja: "オフライン" })
                  : pick({ zh: "离线", en: "Offline", ja: "オフライン" });
          return (
            <View style={{ flexDirection: "row", alignItems: "center", paddingTop: sidebar ? 12 : 18, paddingBottom: 4, paddingHorizontal: 4, gap: 6 }}>
              <Pressable
                onPress={() => {
                  haptics.selection();
                  if (item.locked) {
                    useComputers.getState().select(item.computerKey);
                    router.push("/unlock");
                    return;
                  }
                  toggleComputerGroupFolded(item.computerKey);
                }}
                accessibilityRole="button"
                accessibilityState={item.locked ? undefined : { expanded: !item.collapsed }}
                accessibilityLabel={
                  item.locked
                    ? pick({
                        zh: `${item.computerName} 已锁定，输入访问密码解锁`,
                        en: `${item.computerName} is locked. Enter password to unlock`,
                        ja: `${item.computerName} はロック中です。パスワードを入力して解除`,
                      })
                    : pick({
                        zh: `${item.computerName}，${item.count} 个会话`,
                        en: `${item.computerName}, ${item.count} sessions`,
                        ja: `${item.computerName}、${item.count} 件のセッション`,
                      })
                }
                hitSlop={4}
                style={({ pressed }) => ({
                  flex: 1,
                  minWidth: 0,
                  minHeight: 34,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 7,
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                {item.locked ? (
                  <Icon sf="lock.fill" md="lock" size={13} color={colors.waiting} />
                ) : (
                  <>
                    <AnimatedChevron open={!item.collapsed} direction="right" size={11} color={colors.tertiaryLabel} />
                    <LinkDot health={item.online ? "online" : item.connecting ? "connecting" : "offline"} />
                  </>
                )}
                <Text numberOfLines={1} style={[type.headline, { flexShrink: 1, color: colors.label }]}>
                  {item.computerName}
                </Text>
                {!item.locked && statusNote ? (
                  <Text numberOfLines={1} style={[type.caption, { color: colors.tertiaryLabel, fontWeight: "500" }]}>
                    {statusNote}
                  </Text>
                ) : null}
                {!item.locked ? (
                  <Text style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"], fontWeight: "500" }]}>
                    {item.count}
                  </Text>
                ) : null}
              </Pressable>
              {item.locked ? (
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    useComputers.getState().select(item.computerKey);
                    router.push("/unlock");
                  }}
                  accessibilityRole="button"
                  hitSlop={8}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    height: 28,
                    paddingHorizontal: 10,
                    borderRadius: 14,
                    borderCurve: "continuous",
                    backgroundColor: colors.waitingSoft,
                    opacity: pressed ? 0.65 : 1,
                  })}
                >
                  <Text style={[type.caption, { color: colors.waiting, fontWeight: "600" }]}>
                    {pick({ zh: "解锁", en: "Unlock", ja: "解除" })}
                  </Text>
                  <Icon sf="chevron.right" md="chevron_right" size={10} color={colors.waiting} weight="semibold" />
                </Pressable>
              ) : item.online ? (
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    useComputers.getState().select(item.computerKey);
                    router.push({ pathname: "/new", params: { computerKey: item.computerKey } });
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={pick({
                    zh: `在 ${item.computerName} 新建会话`,
                    en: `New session on ${item.computerName}`,
                    ja: `${item.computerName} で新規セッション`,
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
                  <Icon sf="plus" md="add" size={14} color={colors.secondaryLabel} weight="semibold" />
                </Pressable>
              ) : null}
            </View>
          );
        }
        case "project-header":
          return (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingTop: item.indented ? 10 : sidebar ? 12 : 16,
                paddingBottom: sidebar ? 4 : 6,
                paddingLeft: item.indented ? 14 : 4,
                paddingRight: 4,
                gap: 6,
              }}
            >
              <Pressable
                onPress={() => {
                  haptics.selection();
                  toggleProjectGroupFolded(item.foldKey);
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
                    if (allScope) useComputers.getState().select(item.computerKey);
                    router.push({
                      pathname: "/new",
                      params: allScope ? { cwd: item.cwd, computerKey: item.computerKey } : { cwd: item.cwd },
                    });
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
          if (sidebar) {
            return (
              <SessionRow
                sidebar
                session={item.session}
                computerKey={allScope ? item.computerKey : undefined}
                computerName={item.computerName}
                now={now}
                selected={selectedId === item.session.id && (!allScope || selectedComputerKey === item.computerKey)}
                onPress={() => onSelect(item.session.id, allScope ? item.computerKey : undefined)}
              />
            );
          }
          return (
            <View style={compact && !sidebar && item.position !== "last" && item.position !== "only" ? { paddingBottom: 8 } : undefined}>
              <NeedCard
                session={item.session}
                computerKey={allScope ? item.computerKey : undefined}
                computerName={item.computerName}
                position={compact ? "only" : item.position}
                now={now}
                onPress={() => onSelect(item.session.id, allScope ? item.computerKey : undefined)}
              />
            </View>
          );
        case "row":
          return (
            <View style={compact && !sidebar && item.position !== "last" && item.position !== "only" ? { paddingBottom: 8 } : undefined}>
              <SwipeableSessionRow
                sidebar={sidebar}
                session={item.session}
                computerKey={allScope ? item.computerKey : undefined}
                computerName={item.computerName}
                position={compact ? "only" : item.position}
                showProject={item.showProject}
                now={now}
                onSelect={onSelect}
                selected={selectedId === item.session.id && (!allScope || selectedComputerKey === item.computerKey)}
                pinned={pinnedSet.has(item.session.id)}
                snoozed={isSessionSnoozed(item.session, now, snoozedMap)}
              />
            </View>
          );
        case "terminal":
          return (
            <View style={compact && !sidebar && item.position !== "last" && item.position !== "only" ? { paddingBottom: 8 } : undefined}>
              <TerminalRow
                sidebar={sidebar}
                terminal={item.terminal}
                computerKey={allScope ? item.computerKey : undefined}
                computerName={item.computerName}
                showProject={item.showProject}
                position={compact ? "only" : item.position}
                now={now}
              />
            </View>
          );
      }
    },
    [now, compact, sidebar, onSelect, selectedId, selectedComputerKey, pinnedSet, snoozedMap, pick, allScope],
  );

  const openHeroFromIsland = useCallback(() => {
    const deep = liveActivityPayload.deepLink ?? "";
    const targetComp = liveActivityPayload.computerKey || undefined;
    const sessionMatch = /\/session\/([^/?#]+)/.exec(deep);
    if (sessionMatch?.[1]) {
      onSelect(decodeURIComponent(sessionMatch[1]), targetComp);
      return;
    }
    const termMatch = /\/terminal\/([^/?#]+)/.exec(deep);
    if (termMatch?.[1]) {
      if (targetComp) useComputers.getState().select(targetComp);
      router.push({
        pathname: "/terminal/[id]",
        params: targetComp ? { id: decodeURIComponent(termMatch[1]), computerKey: targetComp } : { id: decodeURIComponent(termMatch[1]) },
      });
      return;
    }
    if (deep.includes("/activity?")) {
      try {
        const parsed = new URL(deep.replace(/^linkshell:\/\/\//, "https://linkshell.local/"));
        const comp = parsed.searchParams.get("computer") ?? targetComp;
        const sess = parsed.searchParams.get("session");
        const term = parsed.searchParams.get("terminal");
        if (sess) {
          onSelect(sess, comp ?? undefined);
          return;
        }
        if (term) {
          if (comp) useComputers.getState().select(comp);
          router.push({
            pathname: "/terminal/[id]",
            params: comp ? { id: term, computerKey: comp } : { id: term },
          });
        }
      } catch {
        // Ignore malformed link.
      }
    }
  }, [liveActivityPayload.deepLink, liveActivityPayload.computerKey, onSelect]);

  const padCenteredEmpty = Platform.OS === "ios" && Platform.isPad && compact && (!listLoaded || empty);
  const lowBatteryBanner =
    !allScope && lowBattery && power?.percent !== null && power?.percent !== undefined ? (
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
          marginBottom: 8,
        }}
      >
        <Icon sf="battery.25" md="battery_alert" size={15} color={colors.danger} />
        <Text style={[type.caption, { flex: 1, color: colors.danger, fontWeight: "600" }]}>
          {t("power.lowBatteryWarning", { percent: Math.round(power.percent) })}
        </Text>
      </View>
    ) : null;

  const listData = (!allScope && connectionStatus === "locked") || (allScope && allLocked) || !listLoaded || empty
    ? []
    : searching
      ? results
      : items;

  const showSearch = searchOpen || searching;
  const toggleSearch = () => {
    haptics.selection();
    if (showSearch) setQuery("");
    setSearchOpen(!showSearch);
  };
  const summaryNode = (
    <Summary
      small={padRail || inlineControls}
      batteryPercent={!allScope && power?.onBattery ? power.percent : null}
      lowBattery={!allScope && lowBattery}
      allScope={allScope}
      onlineCount={allOnlineCount}
      totalCount={computers.length}
      anyConnecting={allAnyConnecting}
    />
  );

  const listRef = useRef<LegendListRef>(null);
  const listScope = allScope ? null : computer.key;
  // The controls are now reachable even hundreds of rows down the list.
  useEffect(() => {
    void listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [listScope, filter, sortMode, query]);

  const listLayout = {
    paddingHorizontal: sidebar ? 8 : compact ? 12 : 16,
    ...(padCenteredEmpty ? { maxWidth: 480, width: "100%", alignSelf: "center" } as const : {}),
  };

  return (
    <>
      <View style={listLayout}>
        {padRail ? (
          <PadSidebarHeader
            summary={summaryNode}
            query={query}
            onChangeQuery={setQuery}
            searching={searching}
            searchOpen={showSearch}
            onToggleSearch={toggleSearch}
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
                {summaryNode}
              </View>
              {listLoaded && !empty && !searching ? (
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
                    {!narrowHeader ? (
                      <>
                        <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontWeight: "600" }]}>
                          {sortMode === "project"
                            ? pick({ zh: "按项目", en: "By Project", ja: "プロジェクト別" })
                            : pick({ zh: "按活跃", en: "Recent", ja: "最近順" })}
                        </Text>
                        <Icon sf="chevron.up.chevron.down" md="unfold_more" size={10} color={colors.tertiaryLabel} />
                      </>
                    ) : null}
                  </View>
                </AppMenu>
              ) : null}
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                {showSearch || (listLoaded && !empty) ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={showSearch ? t("common.cancel") : t("common.search")}
                    accessibilityState={{ expanded: showSearch }}
                    onPress={toggleSearch}
                    style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
                  >
                    <Icon sf={showSearch ? "xmark" : "magnifyingglass"} md={showSearch ? "close" : "search"} size={18} color={colors.label} />
                  </Pressable>
                ) : null}
                {inlineControls || Platform.OS !== "ios" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={NEW_SESSION.label}
                    onPress={() => {
                      haptics.selection();
                      NEW_SESSION.onPress();
                    }}
                    style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
                  >
                    <Icon {...NEW_SESSION.icon} size={21} color={colors.label} weight="medium" />
                  </Pressable>
                ) : null}
              </View>
            </View>
            {showSearch ? (
              <PageSearch
                compact
                autoFocus
                value={query}
                onChangeText={setQuery}
                placeholder={
                  allScope
                    ? pick({ zh: "搜索所有电脑的会话…", en: "Search all computers…", ja: "すべての PC を検索…" })
                    : `${t("common.search")}…`
                }
              />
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
      </View>
      <LegendList
        ref={listRef}
        data={listData}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.type}
        renderItem={renderItem}
        extraData={`${sidebar}:${allScope ? "all" : "one"}:${selectedId ?? ""}:${selectedComputerKey ?? ""}:${now}:${filter}:${sortMode}:${Object.keys(foldedGroups).join(",")}:${Object.keys(foldedComputers).join(",")}:${locale}:${pinnedIds.join(",")}:${Object.keys(snoozedMap).join(",")}:${retained.version}:${Platform.OS === "android" ? (scheme ?? "") : ""}`}
        estimatedItemSize={sidebar ? SIDEBAR_ROW_HEIGHT : 64}
        showsVerticalScrollIndicator={!sidebar}
        recycleItems
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          ...listLayout,
          paddingBottom: padRail ? 12 : 24 + chrome.bottomInset,
        }}
        style={{ flex: 1, backgroundColor: colors.background }}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onEndReached={onEndReached}
        onEndReachedThreshold={0.4}
        ListHeaderComponent={
          <View>
            {lowBatteryBanner}
            {!searching &&
            liveActivityPayload.active &&
            ((liveActivityPayload.phase === "stale" && !settling) ||
              filter === "pinned" ||
              filter === "terminals" ||
              filter === "snoozed") ? (
              <AttentionIsland payload={liveActivityPayload} onOpenHero={openHeroFromIsland} />
            ) : null}
            {!allScope ? <ConnectionBanner /> : null}
            {!allScope && loaded && error && online ? (
              // The list on screen is the last one that loaded; say that this refresh didn't.
              <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4, paddingTop: 8 }]}>
                {pick({ zh: "没能刷新会话列表，下拉可重试", en: "Couldn't refresh sessions. Pull down to retry.", ja: "セッションを更新できませんでした。引き下げて再試行してください。" })}
              </Text>
            ) : null}
          </View>
        }
        ListFooterComponent={
          listLoaded && !empty && !searching ? (
            <Pressable
              onPress={() => router.push({ pathname: "/archived", params: { scope: allScope ? "all" : "current" } })}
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
          ) : (!allScope && connectionStatus === "locked") || (allScope && allLocked) ? (
            // Nothing loads until the password is given: a spinner here would never end.
            <LockedComputer />
          ) : !listLoaded ? (
            (allScope ? allAnyConnecting : connectionStatus === "connecting") ? (
              <LoadingState label={t("connection.reconnecting")} />
            ) : !allScope && error ? (
              <EmptyState
                icon={{ sf: "exclamationmark.triangle", md: "warning" }}
                title={pick({ zh: "读取会话失败", en: "Unable to load sessions", ja: "セッションの読み込みに失敗しました" })}
                message={error}
                action={{ title: t("common.retry"), onPress: () => void refresh() }}
              />
            ) : !allScope && offline ? (
              <WaitingForComputer what={t("nav.sessions")} />
            ) : (
              <LoadingState label={t("common.loading")} />
            )
          ) : searching ? (
            <EmptyState
              icon={{ sf: "magnifyingglass", md: "search" }}
              title={t("session.noMatches")}
              message={
                allScope
                  ? pick({
                      zh: "可以搜电脑名、标题、消息、项目、分支和 Agent。",
                      en: "Search by computer, session title, prompt, project, branch, or agent.",
                      ja: "コンピュータ名、タイトル、メッセージ、プロジェクト、ブランチ、Agent 名で検索できます。",
                    })
                  : pick({
                      zh: "可以搜标题、消息、项目、分支和 Agent。",
                      en: "Search by session title, prompt, project, branch, or agent.",
                      ja: "タイトル、メッセージ、プロジェクト、ブランチ、Agent 名で検索できます。",
                    })
              }
            />
          ) : allScope && allOnlineCount === 0 ? (
            <EmptyState
              icon={{ sf: "laptopcomputer", md: "computer" }}
              title={pick({ zh: "电脑均离线", en: "All computers offline", ja: "すべての PC がオフラインです" })}
              message={pick({
                zh: "任意一台电脑上线后，它的会话会自动显示在这里。",
                en: "Sessions appear here automatically as soon as any computer comes online.",
                ja: "いずれかのコンピュータがオンラインになると、セッションが自動的に表示されます。",
              })}
              action={{ title: t("connection.reconnect"), onPress: () => void refreshAllComputers() }}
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
