import type { MenuAction } from "@react-native-menu/menu";
import { router } from "expo-router";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { AppMenu } from "@/components/app-menu";
import { BranchTag } from "@/components/branch-tag";
import { Text } from "@/components/fixed-text";
import type { HeaderMenuItem } from "@/components/header-actions";
import type { Panel } from "@/components/session-workspace";
import { SessionAvatar } from "@/components/session-row";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import type { SessionSummary } from "@linkshell/wire";
import { PadHeaderButton, PadHeaderGlyph, padHeader, usePadHeaderHeight } from "./pad-header";

export interface SessionPaneHeaderConfig {
  sidebarVisible: boolean;
  showBack?: boolean;
  onToggleSidebar: () => void;
  tool: Panel | null;
  onToggleTool: (panel: Panel) => void;
  onOpenTerminal?: () => void;
  onOpenFiles?: () => void;
}

const OUTLINE_ICON = { sf: "list.bullet.indent", md: "toc" } as const;

function toAppMenuActions(items: HeaderMenuItem[], toolsTitle: string) {
  const handlers = new Map<string, () => void>();
  const mapItem = (item: HeaderMenuItem, parent = item.section): MenuAction => {
    // Width or connection changes can move rows while the native menu is open.
    const id = item.toolbarKey ?? `${parent}:${item.title}`;
    if (item.onPress) handlers.set(id, item.onPress);
    return {
      id,
      title: item.title,
      ...(item.checked ? { state: "on" } : {}),
      // The outline is a list of turns; the glass is search, which the sidebar already uses.
      image: item.toolbarKey === "outline" ? OUTLINE_ICON.sf : item.icon.sf,
      ...(item.destructive ? { attributes: { destructive: true } } : {}),
      ...(item.children?.length ? { subactions: item.children.map((child) => mapItem(child, id)) } : {}),
    };
  };
  // Fabric's MenuView only transports one level of subactions. Wrapping Copy
  // or Display in an inline section would silently drop their choices.
  const actions: MenuAction[] = [];
  const tools: MenuAction[] = [];
  const management: MenuAction[] = [];
  for (const item of items) {
    if (item.section === "look" && !item.children) tools.push(mapItem(item));
    else if (item.section === "keep" && !item.children) management.push(mapItem(item));
    else actions.push(mapItem(item));
  }
  if (tools.length > 1) actions.push({ id: "tools", title: toolsTitle, image: "wrench.and.screwdriver", subactions: tools });
  else actions.push(...tools);
  if (management.length) actions.push({ id: "management", title: "", displayInline: true, subactions: management });
  return { actions, handlers };
}

/**
 * The conversation's bar in the split workspace, as tall as the sidebar's and the tools pane's.
 * It carries only what is used all the time: the sidebar, the outline, the remote screen and the
 * tools pane. Each tool is a labelled tab inside that pane; the rest is in the menu.
 */
export const PadSessionHeader = memo(function PadSessionHeader({
  config,
  summary,
  title,
  cwdName,
  branch,
  online,
  started,
  moreMenuItems,
  onOpenOutline,
  onOpenScreen,
}: {
  config: SessionPaneHeaderConfig;
  summary: SessionSummary;
  title: string;
  cwdName: string;
  branch?: string;
  online: boolean;
  started: boolean;
  hasSubagents: boolean;
  subagentsLive: boolean;
  subagentsLabel: string;
  hasMcpToolbar: boolean;
  mcpAppsCount: number;
  moreMenuItems: HeaderMenuItem[];
  onOpenOutline: () => void;
  onOpenScreen?: () => void;
}) {
  const { t, pick } = useLocale();
  const height = usePadHeaderHeight();
  const contentWidth = useContentWidth();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const headerWidth = measuredWidth ?? (contentWidth > 0 ? contentWidth : null);
  // A narrow pane keeps the title: the outline and the screen move into the menu.
  const roomy = headerWidth === null || headerWidth >= 370;
  const showBranch = headerWidth === null || headerWidth >= 360;
  // The pane reopens on the tool last used in it.
  const lastTool = useRef<Panel>("changes");
  useEffect(() => {
    if (config.tool) lastTool.current = config.tool;
  }, [config.tool]);
  const hasTerminalTab = !!config.onOpenTerminal;
  const inline = useMemo(() => ({
    screen: roomy && online,
    outline: roomy && started,
    // One tap away as tabs of the pane the last button opens.
    changes: true,
    preview: true,
    terminal: hasTerminalTab,
    files: true,
    agents: false,
    mcp: false,
  }), [roomy, online, started, hasTerminalTab]);
  const toolsTitle = pick({ zh: "工具", en: "Tools", ja: "ツール" });
  const paneMenu = useMemo(() => toAppMenuActions(
    moreMenuItems.filter((item) => !item.toolbarKey || !inline[item.toolbarKey]),
    toolsTitle,
  ), [moreMenuItems, inline, toolsTitle]);
  const handleOpenScreen = onOpenScreen ?? (() => router.push("/screen"));

  return (
    <View
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.width);
        if (next > 0) setMeasuredWidth((prev) => (prev === next ? prev : next));
      }}
      style={[padHeader.bar, { height, gap: 8, overflow: "hidden", backgroundColor: colors.plain }]}
    >
      {config.showBack ? (
        <PadHeaderButton
          icon={{ sf: "chevron.left", md: "arrow_back" }}
          label={pick({ zh: "返回会话列表", en: "Back to sessions", ja: "セッション一覧に戻る" })}
          onPress={config.onToggleSidebar}
        />
      ) : (
        <PadHeaderButton
          icon={{ sf: "sidebar.left", md: "view_sidebar" }}
          label={t("nav.sessions")}
          expanded={config.sidebarVisible}
          onPress={config.onToggleSidebar}
        />
      )}
      <SessionAvatar session={summary} size={24} surface={colors.plain} reachable={online} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
          <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, flexShrink: 1 }]}>
            {cwdName}
          </Text>
          {branch && showBranch ? <BranchTag branch={branch} max={roomy ? 18 : 12} own={!!summary.worktree} /> : null}
        </View>
      </View>
      <View style={padHeader.group}>
        {inline.outline ? <PadHeaderButton icon={OUTLINE_ICON} label={t("session.outline")} onPress={onOpenOutline} /> : null}
        {inline.screen ? (
          <PadHeaderButton
            icon={{ sf: "display", md: "desktop_windows" }}
            label={pick({ zh: "打开远程屏幕", en: "Remote screen", ja: "リモート画面" })}
            onPress={handleOpenScreen}
          />
        ) : null}
        <PadHeaderButton
          icon={{ sf: "sidebar.right", md: "view_sidebar" }}
          label={pick({ zh: "工具面板", en: "Tools pane", ja: "ツールパネル" })}
          expanded={config.tool !== null}
          onPress={() => config.onToggleTool(config.tool ?? lastTool.current)}
        />
        <AppMenu
          actions={paneMenu.actions}
          shouldOpenOnLongPress={false}
          onOpenMenu={() => haptics.selection()}
          onPressAction={({ nativeEvent }) => {
            paneMenu.handlers.get(nativeEvent.event)?.();
          }}
        >
          <PadHeaderGlyph icon={{ sf: "ellipsis", md: "more_vert" }} label={pick({ zh: "更多", en: "More", ja: "その他" })} />
        </AppMenu>
      </View>
    </View>
  );
});
