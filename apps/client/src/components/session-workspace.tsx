import { ComputerPreviewVisible } from "@/lib/use-computer-preview";
import { createContext, memo, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BackHandler, Platform, ScrollView, StyleSheet, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { useHeaderHeight, useIsFocused } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { router } from "expo-router";
import { ChangesContent } from "@/screens/changes-screen";
import { SideContent } from "@/screens/side-screen";
import { PreviewContent } from "@/screens/preview-screen";
import type { TerminalInfo } from "@linkshell/wire";
import { PadFilesPane } from "@/components/pad/pad-files-pane";
import { PadHeaderButton, padHeader, usePadHeaderHeight } from "@/components/pad/pad-header";
import { PadSpringPressable } from "@/components/pad/pad-motion";
import { PadPaneResizer, usePadToolWidth } from "@/components/pad/pad-pane-resizer";
import { useHasPadTabs, usePadRail } from "@/components/pad/pad-rail-tabs";
import { PadTerminalPane } from "@/components/pad/pad-terminal-pane";
import { usePadTerminalTabs } from "@/components/pad/use-pad-terminal-tabs";
import { useLocale } from "@/lib/locale";
import { terminalState } from "@/lib/terminals";
import { ConsumedTopInset, usePageGeometry, usePageInsets } from "./adaptive-page";
import { MountedMotionPane, type PaneFrame } from "./mounted-motion-pane";
import { PreviewPicker } from "@/screens/ports-screen";
import { useClient } from "@/lib/client";
import { workspaceLayout } from "@/lib/workspace-layout";
import { hasSideToolbar, homeNavigationLayout } from "@/lib/home-layout";
import { SessionFoldLayoutContext } from "@/lib/session-fold-layout";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Icon, type IconProps } from "./icon";
import { haptics } from "@/lib/haptics";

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
  const geometry = usePageGeometry();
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
  const defaultToolWidth = Math.min(440, Math.max(340, Math.round(width * 0.44)));
  const resolvedTool = padToolWidth.resolve(defaultToolWidth, width, width);
  // Only a physical hinge needs empty space between the two panes.
  const gap = folded ? baseGap : 0;
  const toolWidth = !split || laptop ? width : allowEmbeddedTools ? resolvedTool.width : folded ? after : Math.round(width / 2);
  // In tabletop/laptop mode, keep chat strictly below the horizontal hinge so messages/composer never straddle the crease.
  const laptopChatTop = Math.max(chatTop, before + baseGap);
  const chat: PaneFrame = laptop
    ? { left: 0, top: laptopChatTop, width, height: Math.max(0, height - laptopChatTop - bottom) }
    : {
        left: folded && !activeToolsOpen ? before + baseGap : 0,
        top: chatTop,
        width: !chatVisible ? 0 : activeToolsOpen ? width - toolWidth - gap : folded ? after : width,
        height: Math.max(0, height - chatTop),
      };
  const tools: PaneFrame = {
    left: activeToolsOpen ? width - toolWidth : width,
    top: safeTop,
    width: activeToolsOpen ? toolWidth : 0,
    height: Math.max(0, (laptop ? before : height) - safeTop),
  };
  const consumedChatTop = Platform.OS === "android" ? insets.top : chat.top;
  const consumedToolsTop = Platform.OS === "android" ? insets.top : tools.top;
  const safePanel: Panel = !allowEmbeddedTools && (panel === "terminal" || panel === "files") ? "changes" : panel;
  return (
    <Workspace value={context}>
      <View style={{ flex: 1, backgroundColor: colors.plain }}>
        <View style={{ flex: 1, overflow: "hidden" }}>
          <MountedMotionPane fixedWidth={chat.width > 0 ? chat.width : undefined} frame={chat} visible={chatVisible}>
            <ConsumedTopInset height={consumedChatTop}><SessionFoldLayoutContext value={foldLayout}><ComputerPreviewVisible value={chatVisible}>{children}</ComputerPreviewVisible></SessionFoldLayoutContext></ConsumedTopInset>
          </MountedMotionPane>
          {allowEmbeddedTools && activeToolsOpen && chatVisible ? (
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
            fixedWidth={toolWidth}
            frame={tools}
            visible={activeToolsOpen}
            style={{ backgroundColor: colors.plain, borderLeftWidth: split && !folded ? StyleSheet.hairlineWidth : 0, borderLeftColor: colors.fill }}
          >
            <ConsumedTopInset height={consumedToolsTop}>
              <SessionTools
                sessionId={sessionId}
                panel={safePanel}
                requestedPort={requestedPort}
                onPanel={showPanel}
                onClose={closeTools}
                active={focused && activeToolsOpen}
                allowTerminal={allowEmbeddedTools}
                allowFiles={allowEmbeddedTools}
                terminalId={padTerminals.terminalIdFor(sessionId)}
                availableTerminals={padTerminals.availableTerminals}
                onTerminalChange={padTerminals.selectTerminal}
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

export const SessionTools = memo(function SessionTools({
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
  const headerHeight = usePadHeaderHeight();
  const reduced = useReducedMotion();
  const tabStripRef = useRef<ScrollView>(null);
  const tabStripWidthRef = useRef(0);
  const tabContentWidthRef = useRef(0);
  const [tabRects, setTabRects] = useState<Partial<Record<Panel, { x: number; width: number }>>>({});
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
      preview: t("nav.ports"),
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
      if (!rect) return;
      const viewportW = tabStripWidthRef.current;
      if (viewportW <= 0) return;
      const maxOffset = Math.max(0, tabContentWidthRef.current - viewportW);
      if (maxOffset <= 0) return;
      const targetX = Math.max(0, Math.min(maxOffset, rect.x + rect.width / 2 - viewportW / 2));
      tabStripRef.current?.scrollTo({ x: targetX, animated: animate && !reduced });
    },
    [reduced],
  );
  useEffect(() => {
    if (!activeTabRect || activeTabRect.width <= 0) return;
    scrollActiveTabIntoView(activeTabRect, true);
  }, [activeTabRect, scrollActiveTabIntoView]);
  const tabButtons = panels.map((item) => {
    const label = panelLabels[item];
    const selected = panel === item;
    return (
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
        accessibilityLabel={pick({ zh: `${label}面板`, en: `${label} panel`, ja: `${label}パネル` })}
        hitSlop={{ top: 6, bottom: 6 }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          height: 32,
          paddingHorizontal: 12,
          borderRadius: 16,
          borderCurve: "continuous",
          // The same capsule in light and dark: `card` was white on the white pane.
          backgroundColor: selected ? colors.fill : "transparent",
        }}
      >
        <Icon {...PANEL_ICON[item]} size={14} color={selected ? colors.label : colors.secondaryLabel} />
        <Text style={[type.footnote, { color: selected ? colors.label : colors.secondaryLabel, fontWeight: selected ? "600" : "500" }]}>{label}</Text>
      </PadSpringPressable>
    );
  });
  const fullScreen = { sf: "arrow.up.left.and.arrow.down.right", md: "open_in_full" } as const;
  return (
    <View style={{ flex: 1, backgroundColor: colors.plain }}>
      <View style={[padHeader.bar, { height: headerHeight, gap: 4 }]}>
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
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4 }}
        >
          {tabButtons}
        </ScrollView>
        {panel === "preview" && port !== null ? (
          <PadHeaderButton
            icon={{ sf: "arrow.left.arrow.right", md: "swap_horiz" }}
            label={pick({ zh: "切换端口", en: "Switch Port", ja: "ポート切替" })}
            onPress={() => setPort(null)}
          />
        ) : null}
        {allowTerminal && panel === "terminal" && onCreateTerminal ? (
          <PadHeaderButton
            icon={{ sf: "plus", md: "add" }}
            label={pick({ zh: "新建终端", en: "New terminal", ja: "新しいターミナル" })}
            onPress={onCreateTerminal}
          />
        ) : null}
        {allowTerminal && panel === "terminal" && terminalId ? (
          <PadHeaderButton
            icon={fullScreen}
            size={14}
            label={pick({ zh: "全屏打开终端", en: "Open terminal full screen", ja: "ターミナルを全画面で開く" })}
            onPress={() => router.push({ pathname: "/terminal/[id]", params: { id: terminalId } })}
          />
        ) : null}
        {allowFiles && panel === "files" ? (
          <PadHeaderButton
            icon={fullScreen}
            size={14}
            label={pick({ zh: "全屏打开文件", en: "Open files full screen", ja: "ファイルを全画面で開く" })}
            onPress={() => {
              const targetPath = filesPathRef.current ?? cwd;
              router.push({ pathname: "/files", params: targetPath ? { path: targetPath } : {} });
            }}
          />
        ) : null}
        {onClose ? (
          <PadHeaderButton
            icon={{ sf: "xmark", md: "close" }}
            label={pick({ zh: "关闭侧栏，返回对话", en: "Close pane and return to chat", ja: "パネルを閉じてチャットに戻る" })}
            onPress={onClose}
          />
        ) : null}
      </View>
      <View onLayout={(event) => { const { width, height } = event.nativeEvent.layout; const nw = Math.round(width); const nh = Math.round(height); setBody((current) => current.width === nw && current.height === nh ? current : { width: nw, height: nh }); }} style={{ flex: 1, overflow: "hidden" }}>
        <MountedMotionPane fixedWidth={body.width || undefined} frame={{ left: panel === "changes" ? 0 : -12, top: 0, ...body }} visible={panel === "changes"}>
          {changesVisited ? <ChangesContent sessionId={sessionId} embedded active={active && panel === "changes"} /> : null}
        </MountedMotionPane>
        <MountedMotionPane fixedWidth={body.width || undefined} frame={{ left: panel === "preview" ? 0 : 12, top: 0, ...body }} visible={panel === "preview"}>
          <>
            {port !== null ? <PreviewContent key={port} port={port} sessionId={sessionId} embedded active={active && panel === "preview"} /> : null}
            <View style={{ flex: 1, display: port === null ? "flex" : "none" }}>{previewVisited || (active && panel === "preview") ? <PreviewPicker cwd={cwd} onOpen={setPort} active={panel === "preview" && port === null && active} /> : null}</View>
          </>
        </MountedMotionPane>
        {side ? (
          <MountedMotionPane fixedWidth={body.width || undefined} frame={{ left: panel === "side" ? 0 : 12, top: 0, ...body }} visible={panel === "side"}>
            {sideVisited ? <SideContent sessionId={sessionId} embedded active={active && panel === "side"} /> : null}
          </MountedMotionPane>
        ) : null}
        {allowTerminal ? (
          <MountedMotionPane fixedWidth={body.width || undefined} frame={{ left: panel === "terminal" ? 0 : 12, top: 0, ...body }} visible={panel === "terminal"}>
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
          <MountedMotionPane fixedWidth={body.width || undefined} frame={{ left: panel === "files" ? 0 : 12, top: 0, ...body }} visible={panel === "files"}>
            {filesVisited ? (
              <PadFilesPane
                active={active && panel === "files"}
                initialPath={cwd}
                onPathChange={handleFilesPathChange}
              />
            ) : null}
          </MountedMotionPane>
        ) : null}
      </View>
    </View>
  );
});
