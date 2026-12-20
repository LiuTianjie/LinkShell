import { ComputerPreviewVisible } from "@/lib/use-computer-preview";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, BackHandler, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useHeaderHeight, useIsFocused } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { Text, TextInput } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { router } from "expo-router";
import { ChangesContent } from "@/screens/changes-screen";
import { SideContent } from "@/screens/side-screen";
import { PreviewContent } from "@/screens/preview-screen";
import type { TerminalInfo } from "@linkshell/wire";
import { PadFilesPane } from "@/components/pad/pad-files-pane";
import { PAD_EASE_OUT, PAD_SPRING_SNAPPY, PadSpringPressable } from "@/components/pad/pad-motion";
import { PadPaneResizer, usePadToolWidth } from "@/components/pad/pad-pane-resizer";
import { useHasPadTabs, usePadRail } from "@/components/pad/pad-rail-tabs";
import { PadTerminalPane } from "@/components/pad/pad-terminal-pane";
import { usePadTerminalTabs } from "@/components/pad/use-pad-terminal-tabs";
import { useLocale } from "@/lib/locale";
import { terminalState } from "@/lib/terminals";
import { ConsumedTopInset, usePageInsets } from "./adaptive-page";
import { MountedMotionPane, type PaneFrame } from "./mounted-motion-pane";
import { usePorts } from "@/lib/ports";
import { useClient } from "@/lib/client";
import { useLayoutGeometry } from "@/lib/use-layout-geometry";
import { workspaceLayout } from "@/lib/workspace-layout";
import { hasSideToolbar, homeNavigationLayout } from "@/lib/home-layout";
import { SessionFoldLayoutContext } from "@/lib/session-fold-layout";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { Icon, type IconProps } from "./icon";
import { Button } from "./button";
import { PortRow } from "./port-row";
import { positionOf } from "./session-row";
import { haptics } from "@/lib/haptics";
import { LayoutProbe } from "../../modules/link-layout";

export type Panel = "changes" | "preview" | "side" | "terminal" | "files";
const PANEL_ICON: Record<Panel, Pick<IconProps, "sf" | "md">> = {
  changes: { sf: "plus.forwardslash.minus", md: "difference" },
  preview: { sf: "globe", md: "language" },
  side: { sf: "bubble.left.and.text.bubble.right", md: "forum" },
  terminal: { sf: "terminal", md: "terminal" },
  files: { sf: "folder", md: "folder_open" },
};
const Workspace = createContext<{
  split: boolean;
  headerConsumed: boolean;
  show: (panel: Panel, port?: number) => void;
  openTerminal?: () => void;
  openFiles?: () => void;
} | null>(null);
export const useSessionWorkspace = () => use(Workspace);

const NOOP = () => {};

/** The conversation and browser stay mounted while the window folds or resizes. */
export function SessionWorkspace({ sessionId, initialPanel, children }: { sessionId: string; initialPanel?: Panel; children: ReactNode }) {
  const window = useWindowDimensions();
  const geometry = useLayoutGeometry();
  const { width, height } = geometry.frame;
  const regions = geometry.metrics?.divisions ?? [];
  const { split, folded, gap: baseGap, axis, before, after } = workspaceLayout(width, window.fontScale, regions, height);
  const [panel, setPanel] = useState<Panel>(initialPanel ?? "changes");
  const [requestedPort, setRequestedPort] = useState<number | null>(null);
  const [toolsOpen, setToolsOpen] = useState(!!initialPanel);
  const insets = usePageInsets();
  const systemInsets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const focused = useIsFocused();
  const padRail = usePadRail();
  const padTabs = useHasPadTabs();
  const sideToolbar = Platform.OS === "ios" && !padTabs && hasSideToolbar(systemInsets);
  const allowEmbeddedTools = (padRail || sideToolbar) && split && axis === "row" && !folded;
  const session = useClient((state) => state.sessions[sessionId]);
  const laptop = folded && axis === "column";
  const showPanel = useCallback((next: Panel, nextPort?: number) => {
    if (next === "preview" && typeof nextPort === "number") setRequestedPort(nextPort);
    setPanel(next);
    setToolsOpen(true);
  }, []);
  const closeTools = useCallback(() => {
    setToolsOpen(false);
  }, []);
  useEffect(() => {
    if (!allowEmbeddedTools && (panel === "terminal" || panel === "files")) {
      setToolsOpen(false);
      setPanel("changes");
    }
  }, [allowEmbeddedTools, panel]);
  const padTerminals = usePadTerminalTabs({
    enabled: allowEmbeddedTools,
    threePane: false,
    selected: session,
    onShowPanel: showPanel,
    onCollapseSidebar: NOOP,
  });
  const openFiles = useCallback(() => showPanel("files"), [showPanel]);
  const padToolWidth = usePadToolWidth(allowEmbeddedTools);
  useEffect(() => {
    if (Platform.OS !== "android" || !focused || !toolsOpen) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      closeTools();
      return true;
    });
    return () => subscription.remove();
  }, [focused, toolsOpen, closeTools]);
  // On Android, the pushed session route has an opaque native Toolbar that already consumes the top safe area.
  const safeTop = Platform.OS === "ios"
    ? Math.max(8, insets.top, homeNavigationLayout(insets, systemInsets, headerHeight).contentTop)
    : 0;
  // The iOS list adjusts its own inset and must scroll behind the transparent bar.
  // Folded panes keep their explicit bounds so content cannot cross the hinge.
  const chatTop = Platform.OS === "ios" && !folded ? 0 : safeTop;
  const headerConsumed = Platform.OS === "android" || chatTop > 0;
  const context = useMemo(
    () => ({
      split,
      headerConsumed,
      show: showPanel,
      ...(allowEmbeddedTools ? { openTerminal: padTerminals.openTerminal, openFiles } : {}),
    }),
    [split, headerConsumed, showPanel, allowEmbeddedTools, padTerminals.openTerminal, openFiles],
  );
  const bottom = laptop ? insets.bottom : 0;
  const foldLayout = useMemo(() => laptop ? { bottomReserved: bottom } : null, [laptop, bottom]);
  const activeToolsOpen = toolsOpen && (allowEmbeddedTools || (panel !== "terminal" && panel !== "files"));
  const chatVisible = split || !activeToolsOpen;
  const gap = allowEmbeddedTools ? 12 : baseGap;
  const leftMargin = allowEmbeddedTools && sideToolbar ? 12 : 0;
  const rightMargin = 12;
  const defaultToolWidth = Math.min(440, Math.max(340, Math.round(width * 0.44)));
  const availableForSplit = Math.max(0, width - leftMargin - gap - rightMargin);
  const resolvedTool = padToolWidth.resolve(defaultToolWidth, width, availableForSplit);
  const toolWidth = resolvedTool.width;
  // In tabletop/laptop mode, keep chat strictly below the horizontal hinge so messages/composer never straddle the crease.
  const laptopChatTop = Math.max(chatTop, before + baseGap);
  const chat: PaneFrame = laptop
    ? { left: 0, top: laptopChatTop, width, height: Math.max(0, height - laptopChatTop - bottom) }
    : folded && !activeToolsOpen
      ? { left: before + baseGap, top: chatTop, width: after, height: Math.max(0, height - chatTop) }
      : allowEmbeddedTools
        ? {
            left: leftMargin,
            top: chatTop,
            width: chatVisible
              ? Math.max(0, width - leftMargin - (activeToolsOpen ? toolWidth + gap + rightMargin : rightMargin))
              : 0,
            height: Math.max(0, height - chatTop),
          }
        : { left: 0, top: chatTop, width: chatVisible ? activeToolsOpen && split ? before : width : 0, height: Math.max(0, height - chatTop) };
  const tools: PaneFrame = split && axis === "column"
    ? { left: 0, top: safeTop, width, height: activeToolsOpen ? Math.max(0, before - safeTop) : 0 }
    : allowEmbeddedTools
      ? {
          left: activeToolsOpen ? width - toolWidth - rightMargin : width,
          top: safeTop,
          width: activeToolsOpen ? toolWidth : 0,
          height: Math.max(0, height - safeTop - 12),
        }
      : { left: activeToolsOpen ? split ? before + baseGap : 0 : width, top: safeTop, width: activeToolsOpen ? Math.max(0, split ? after - 12 : width) : 0, height: Math.max(0, height - safeTop - 12) };
  const consumedChatTop = Platform.OS === "android" ? insets.top : chat.top;
  const consumedToolsTop = Platform.OS === "android" ? insets.top : tools.top;
  const safePanel: Panel = !allowEmbeddedTools && (panel === "terminal" || panel === "files") ? "changes" : panel;
  return (
    <Workspace value={context}>
      <View style={{ flex: 1, backgroundColor: colors.plain }}>
        <View onLayout={geometry.onLayout} style={{ flex: 1, overflow: "hidden" }}>
          <LayoutProbe onMetrics={geometry.onMetrics} revision={geometry.revision} />
          <MountedMotionPane fixedWidth={chat.width > 0 ? chat.width : undefined} frame={chat} visible={chatVisible}>
            <ConsumedTopInset height={consumedChatTop}><SessionFoldLayoutContext value={foldLayout}><ComputerPreviewVisible value={chatVisible}>{children}</ComputerPreviewVisible></SessionFoldLayoutContext></ConsumedTopInset>
          </MountedMotionPane>
          {allowEmbeddedTools && activeToolsOpen && chatVisible ? (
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
            fixedWidth={allowEmbeddedTools ? toolWidth : Math.max(0, split && axis === "row" ? after - 12 : width)}
            frame={tools}
            visible={activeToolsOpen}
            style={{ borderRadius: radius.panel, borderCurve: "continuous", backgroundColor: colors.background, borderWidth: split ? StyleSheet.hairlineWidth : 0, borderColor: colors.separator }}
          >
            <ConsumedTopInset height={consumedToolsTop}>
              <SessionTools
                sessionId={sessionId}
                panel={safePanel}
                requestedPort={requestedPort}
                onPanel={showPanel}
                onClose={closeTools}
                active={activeToolsOpen}
                allowTerminal={allowEmbeddedTools}
                allowFiles={allowEmbeddedTools}
                terminalId={padTerminals.terminalIdFor(sessionId)}
                availableTerminals={padTerminals.availableTerminals}
                onTerminalChange={(nextId) => padTerminals.setTerminalForSession(sessionId, nextId)}
                onSelectTerminal={padTerminals.selectTerminal}
                onCloseTerminal={padTerminals.closeTerminal}
                onCreateTerminal={session ? () => padTerminals.createTerminal(session.id, session.cwd) : undefined}
              />
            </ConsumedTopInset>
          </MountedMotionPane>
        </View>
      </View>
    </Workspace>
  );
}

export function SessionTools({
  sessionId,
  panel,
  requestedPort,
  onPanel,
  onClose,
  active = true,
  allowTerminal = false,
  allowFiles = false,
  terminalId = null,
  availableTerminals,
  onTerminalChange,
  onSelectTerminal,
  onCloseTerminal,
  onCreateTerminal,
}: {
  sessionId: string;
  panel: Panel;
  requestedPort?: number | null;
  onPanel: (panel: Panel) => void;
  onClose?: () => void;
  active?: boolean;
  /** @deprecated Unused; retained for call-site compatibility. */
  motionAction?: number;
  /** @deprecated Unused; retained for call-site compatibility. */
  motionGeometry?: string;
  allowTerminal?: boolean;
  allowFiles?: boolean;
  terminalId?: string | null;
  availableTerminals?: TerminalInfo[];
  onTerminalChange?: (terminalId: string | null) => void;
  onSelectTerminal?: (terminalId: string | null) => void;
  onCloseTerminal?: (terminalId: string) => Promise<void> | void;
  onCreateTerminal?: () => void;
}) {
  const { t, pick } = useLocale();
  const [port, setPort] = useState<number | null>(requestedPort ?? null);
  useEffect(() => {
    if (typeof requestedPort === "number") setPort(requestedPort);
  }, [requestedPort]);
  const [body, setBody] = useState({ width: 0, height: 0 });
  // Mount each tool pane lazily only when opened while active, so closed/hidden panes
  // never burn CPU running diffs or network queries during streaming.
  const [changesVisited, setChangesVisited] = useState(active && panel === "changes");
  useEffect(() => { if (active && panel === "changes") setChangesVisited(true); }, [active, panel]);
  const [previewVisited, setPreviewVisited] = useState(active && panel === "preview");
  useEffect(() => { if (active && panel === "preview") setPreviewVisited(true); }, [active, panel]);
  const [sideVisited, setSideVisited] = useState(active && panel === "side");
  useEffect(() => { if (active && panel === "side") setSideVisited(true); }, [active, panel]);
  const [filesVisited, setFilesVisited] = useState(active && panel === "files");
  useEffect(() => { if (active && panel === "files") setFilesVisited(true); }, [active, panel]);
  const filesPathRef = useRef<string | null>(null);
  const handleFilesPathChange = useCallback((nextPath: string) => {
    filesPathRef.current = nextPath;
  }, []);
  const compactTabs = allowTerminal || allowFiles;
  const reduced = useReducedMotion();
  const tabStripRef = useRef<ScrollView>(null);
  const tabStripWidthRef = useRef(0);
  const tabContentWidthRef = useRef(0);
  const [tabRects, setTabRects] = useState<Partial<Record<Panel, { x: number; width: number }>>>({});
  const indicatorX = useSharedValue(0);
  const indicatorW = useSharedValue(0);
  const hasIndicator = useSharedValue(0);
  const cwd = useClient((state) => state.sessions[sessionId]?.cwd);
  const side = useClient((state) => !!state.machine?.agents.find((agent) => agent.id === state.sessions[sessionId]?.agent)?.capabilities.side);
  const cwdTerminals = useMemo(
    () =>
      allowTerminal && availableTerminals
        ? availableTerminals
            .filter((entry) => !terminalState(entry).ended && (entry.sessionId === sessionId || (!entry.sessionId && (!cwd || entry.cwd === cwd))))
            .sort((a, b) => Number(b.sessionId === sessionId) - Number(a.sessionId === sessionId))
        : [],
    [allowTerminal, availableTerminals, cwd, sessionId],
  );
  const panelLabels = useMemo<Record<Panel, string>>(
    () => ({
      changes: t("nav.changes"),
      preview: pick({ zh: "预览", en: "Preview", ja: "プレビュー" }),
      side: pick({ zh: "旁支", en: "Side", ja: "サイド" }),
      terminal: t("nav.terminals"),
      files: t("nav.files"),
    }),
    [t, pick],
  );
  const panels: Panel[] = [
    "changes",
    "preview",
    ...(side ? (["side"] as const) : []),
    ...(allowTerminal ? (["terminal"] as const) : []),
    ...(allowFiles ? (["files"] as const) : []),
  ];
  const activeTabRect = tabRects[panel];
  const scrollActiveTabIntoView = useCallback(
    (rect: { x: number; width: number } | undefined, animate: boolean) => {
      if (!compactTabs || !rect) return;
      const viewportW = tabStripWidthRef.current;
      if (viewportW <= 0) return;
      const maxOffset = Math.max(0, tabContentWidthRef.current - viewportW);
      if (maxOffset <= 0) return;
      const targetX = Math.max(0, Math.min(maxOffset, rect.x + rect.width / 2 - viewportW / 2));
      tabStripRef.current?.scrollTo({ x: targetX, animated: animate && !reduced });
    },
    [compactTabs, reduced],
  );
  useEffect(() => {
    if (!compactTabs || !activeTabRect || activeTabRect.width <= 0) return;
    if (hasIndicator.value === 0 || reduced) {
      indicatorX.value = activeTabRect.x;
      indicatorW.value = activeTabRect.width;
      hasIndicator.value = 1;
    } else {
      indicatorX.value = withSpring(activeTabRect.x, PAD_SPRING_SNAPPY);
      indicatorW.value = withTiming(activeTabRect.width, { duration: 180, easing: PAD_EASE_OUT });
    }
    scrollActiveTabIntoView(activeTabRect, hasIndicator.value !== 0);
  }, [compactTabs, activeTabRect, hasIndicator, indicatorW, indicatorX, reduced, scrollActiveTabIntoView]);
  // GPU-only compositor transform on a fixed `width: 1` bar (zero animated Yoga layout props).
  const tabIndicatorStyle = useAnimatedStyle(() => {
    const w = Math.max(0.001, indicatorW.value);
    return {
      opacity: hasIndicator.value,
      transform: [
        { translateX: indicatorX.value + (w - 1) / 2 },
        { scaleX: w },
      ],
    };
  });
  const tabButtons = panels.map((item) => {
    const label = panelLabels[item];
    const tabA11yLabel = pick({ zh: `${label}面板`, en: `${label} panel`, ja: `${label}パネル` });
    const selected = panel === item;
    return compactTabs ? (
      <PadSpringPressable
        key={item}
        onLayout={(event) => {
          const nextX = Math.round(event.nativeEvent.layout.x);
          const nextW = Math.round(event.nativeEvent.layout.width);
          setTabRects((prev) => {
            const existing = prev[item];
            if (existing && existing.x === nextX && existing.width === nextW) return prev;
            return { ...prev, [item]: { x: nextX, width: nextW } };
          });
        }}
        onPress={() => { haptics.selection(); onPanel(item); }}
        accessibilityRole="tab"
        accessibilityState={{ selected }}
        accessibilityLabel={tabA11yLabel}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 34,
          paddingHorizontal: 10,
          borderRadius: radius.control,
          borderCurve: "continuous",
          backgroundColor: selected ? colors.card : "transparent",
        }}
      >
        <Icon {...PANEL_ICON[item]} size={14} color={selected ? colors.label : colors.secondaryLabel} />
        <Text style={[type.footnote, { color: selected ? colors.label : colors.secondaryLabel, fontWeight: "600" }]}>{label}</Text>
      </PadSpringPressable>
    ) : (
      <Pressable
        key={item}
        onPress={() => { haptics.selection(); onPanel(item); }}
        accessibilityRole="tab"
        accessibilityState={{ selected }}
        accessibilityLabel={tabA11yLabel}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44, paddingHorizontal: 12, borderRadius: radius.control, borderCurve: "continuous", backgroundColor: selected ? colors.card : "transparent", opacity: pressed ? 0.6 : 1 })}
      >
        <Icon {...PANEL_ICON[item]} size={16} color={selected ? colors.label : colors.secondaryLabel} />
        <Text style={[type.subhead, { color: selected ? colors.label : colors.secondaryLabel, fontWeight: "600" }]}>{label}</Text>
      </Pressable>
    );
  });
  const closeA11yLabel = pick({
    zh: "关闭侧栏，返回对话",
    en: "Close pane and return to chat",
    ja: "パネルを閉じてチャットに戻る",
  });
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: compactTabs ? "nowrap" : "wrap", paddingHorizontal: 10, paddingVertical: 5, minHeight: compactTabs ? 46 : 52, gap: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.separator }}>
        {compactTabs ? (
          <ScrollView
            ref={tabStripRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            onLayout={(event) => {
              tabStripWidthRef.current = Math.round(event.nativeEvent.layout.width);
              scrollActiveTabIntoView(activeTabRect, false);
            }}
            onContentSizeChange={(contentW) => {
              tabContentWidthRef.current = Math.round(contentW);
              scrollActiveTabIntoView(activeTabRect, false);
            }}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4, paddingBottom: 2 }}
          >
            {tabButtons}
            <Animated.View
              pointerEvents="none"
              style={[
                {
                  position: "absolute",
                  bottom: 0,
                  left: 0,
                  width: 1,
                  height: 2,
                  backgroundColor: colors.accent,
                },
                tabIndicatorStyle,
              ]}
            />
          </ScrollView>
        ) : (
          <>
            {tabButtons}
            <View style={{ flex: 1 }} />
          </>
        )}
        {panel === "preview" && port !== null ? (
          <Button
            title={pick({ zh: "切换端口", en: "Switch Port", ja: "ポート切替" })}
            variant="plain"
            size="small"
            onPress={() => setPort(null)}
          />
        ) : null}
        {allowTerminal && panel === "terminal" && onCreateTerminal ? (
          <PadSpringPressable
            onPress={() => { haptics.selection(); onCreateTerminal(); }}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "新建终端", en: "New terminal", ja: "新しいターミナル" })}
            hitSlop={4}
            style={{ width: 32, height: 32, borderRadius: radius.control, borderCurve: "continuous", alignItems: "center", justifyContent: "center" }}
          >
            <Icon sf="plus" md="add" size={15} color={colors.secondaryLabel} />
          </PadSpringPressable>
        ) : null}
        {allowTerminal && panel === "terminal" && terminalId ? (
          <PadSpringPressable
            onPress={() => {
              haptics.selection();
              router.push({ pathname: "/terminal/[id]", params: { id: terminalId } });
            }}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "全屏打开终端", en: "Open terminal full screen", ja: "ターミナルを全画面で開く" })}
            hitSlop={4}
            style={{ width: 32, height: 32, borderRadius: radius.control, borderCurve: "continuous", alignItems: "center", justifyContent: "center" }}
          >
            <Icon sf="arrow.up.left.and.arrow.down.right" md="open_in_full" size={13} color={colors.secondaryLabel} />
          </PadSpringPressable>
        ) : null}
        {allowFiles && panel === "files" ? (
          <PadSpringPressable
            onPress={() => {
              haptics.selection();
              const targetPath = filesPathRef.current ?? cwd;
              router.push({ pathname: "/files", params: targetPath ? { path: targetPath } : {} });
            }}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "全屏打开文件", en: "Open files full screen", ja: "ファイルを全画面で開く" })}
            hitSlop={4}
            style={{ width: 32, height: 32, borderRadius: radius.control, borderCurve: "continuous", alignItems: "center", justifyContent: "center" }}
          >
            <Icon sf="arrow.up.left.and.arrow.down.right" md="open_in_full" size={13} color={colors.secondaryLabel} />
          </PadSpringPressable>
        ) : null}
        {onClose ? (
          compactTabs ? (
            <PadSpringPressable
              onPress={() => { haptics.selection(); onClose(); }}
              accessibilityRole="button"
              accessibilityLabel={closeA11yLabel}
              hitSlop={6}
              style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
            >
              <Icon sf="xmark" md="close" size={14} color={colors.secondaryLabel} />
            </PadSpringPressable>
          ) : (
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={closeA11yLabel} hitSlop={6} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Icon sf="xmark" md="close" size={16} color={colors.secondaryLabel} /></Pressable>
          )
        ) : null}
      </View>
      <View onLayout={(event) => { const { width, height } = event.nativeEvent.layout; const nw = Math.round(width); const nh = Math.round(height); setBody((current) => current.width === nw && current.height === nh ? current : { width: nw, height: nh }); }} style={{ flex: 1, overflow: "hidden" }}>
        <MountedMotionPane frame={{ left: panel === "changes" ? 0 : -12, top: 0, ...body }} visible={panel === "changes"}>
          {changesVisited ? <ChangesContent sessionId={sessionId} embedded active={active && panel === "changes"} /> : null}
        </MountedMotionPane>
        <MountedMotionPane frame={{ left: panel === "preview" ? 0 : 12, top: 0, ...body }} visible={panel === "preview"}>
          <>
            {port !== null ? <PreviewContent key={port} port={port} sessionId={sessionId} embedded /> : null}
            <View style={{ flex: 1, display: port === null ? "flex" : "none" }}>{previewVisited || (active && panel === "preview") ? <PreviewPicker cwd={cwd} onOpen={setPort} active={panel === "preview" && port === null && active} /> : null}</View>
          </>
        </MountedMotionPane>
        {side ? (
          <MountedMotionPane frame={{ left: panel === "side" ? 0 : 12, top: 0, ...body }} visible={panel === "side"}>
            {sideVisited ? <SideContent sessionId={sessionId} embedded /> : null}
          </MountedMotionPane>
        ) : null}
        {allowTerminal ? (
          <MountedMotionPane frame={{ left: panel === "terminal" ? 0 : 12, top: 0, ...body }} visible={panel === "terminal"}>
            <PadTerminalPane
              terminalId={terminalId}
              cwdTerminals={cwdTerminals}
              active={active && panel === "terminal"}
              onTerminalChange={onTerminalChange}
              onSelectTerminal={onSelectTerminal}
              onCloseTerminal={onCloseTerminal}
              onCreateTerminal={onCreateTerminal}
            />
          </MountedMotionPane>
        ) : null}
        {allowFiles ? (
          <MountedMotionPane frame={{ left: panel === "files" ? 0 : 12, top: 0, ...body }} visible={panel === "files"}>
            {filesVisited ? (
              <PadFilesPane
                initialPath={cwd}
                onPathChange={handleFilesPathChange}
              />
            ) : null}
          </MountedMotionPane>
        ) : null}
      </View>
    </View>
  );
}

function PreviewPicker({ cwd, onOpen, active }: { cwd?: string; onOpen: (port: number) => void; active: boolean }) {
  const { pick } = useLocale();
  const { ports, error } = usePorts(active);
  const insets = usePageInsets();
  const [typed, setTyped] = useState("");
  const port = Number(typed);
  const valid = Number.isInteger(port) && port > 0 && port < 65536;
  const sorted = useMemo(() => [...(ports ?? [])].sort((a, b) => Number(b.cwd === cwd) - Number(a.cwd === cwd)), [ports, cwd]);
  return (
    <KeyboardAwareScrollView keyboardShouldPersistTaps="handled" bottomOffset={16} contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 16, gap: 16 }}>
      <View style={{ alignItems: "flex-start", gap: 10, paddingVertical: 12 }}>
        <Icon sf="globe" md="language" size={40} color={colors.secondaryLabel} />
        <Text style={[type.title, { color: colors.label }]}>
          {pick({ zh: "查看运行结果", en: "Preview Running App", ja: "実行結果をプレビュー" })}
        </Text>
        <Text style={[type.subhead, { color: colors.secondaryLabel }]}>
          {pick({
            zh: "打开电脑上的网页，在这里查看效果，继续和 Agent 对话。",
            en: "Open a local web server from your computer here while continuing to chat with the agent.",
            ja: "PC 上のローカル Web サーバーをここで確認しながら Agent と対話できます。",
          })}
        </Text>
      </View>
      {ports === null && !error ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ActivityIndicator size="small" color={colors.secondaryLabel} />
          <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
            {pick({ zh: "正在查找网页服务…", en: "Scanning local servers…", ja: "Web サービスを検索中…" })}
          </Text>
        </View>
      ) : null}
      {ports?.length === 0 ? (
        <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
          {pick({
            zh: "还没有发现网页服务，也可以直接输入端口。",
            en: "No local web servers found yet. You can also enter a port directly.",
            ja: "Web サービスはまだ見つかりません。ポート番号を直接入力することもできます。",
          })}
        </Text>
      ) : null}
      {sorted.map((entry, index) => <PortRow key={entry.port} entry={entry} position={positionOf(index, sorted.length)} onPress={() => onOpen(entry.port)} />)}
      {error ? <Text style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: colors.fill, padding: 10, borderRadius: radius.control, borderCurve: "continuous" }}>
        <Text style={{ fontFamily: mono, color: colors.secondaryLabel }}>localhost:</Text>
        <TextInput
          accessibilityLabel={pick({ zh: "预览端口", en: "Preview port", ja: "プレビューポート" })}
          value={typed}
          onChangeText={(value) => setTyped(value.replace(/\D/g, "").slice(0, 5))}
          placeholder="3000"
          placeholderTextColor={colors.placeholder as string}
          keyboardType="number-pad"
          onSubmitEditing={() => valid && onOpen(port)}
          style={{ flex: 1, minHeight: 44, color: colors.label, fontFamily: mono }}
        />
        <Button title={pick({ zh: "打开", en: "Open", ja: "開く" })} size="small" disabled={!valid} onPress={() => onOpen(port)} />
      </View>
    </KeyboardAwareScrollView>
  );
}
