import type { MenuAction } from "@react-native-menu/menu";
import { router } from "expo-router";
import { memo, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { AgentTile } from "@/components/agent-tile";
import { AppMenu } from "@/components/app-menu";
import { BranchTag } from "@/components/branch-tag";
import { Text } from "@/components/fixed-text";
import type { HeaderMenuItem } from "@/components/header-actions";
import { Icon } from "@/components/icon";
import type { Panel } from "@/components/session-workspace";
import { StatusDot, sessionDot } from "@/components/status";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import type { SessionSummary } from "@linkshell/wire";
import { PadActiveBounce, PadSpringPressable } from "./pad-motion";

export interface SessionPaneHeaderConfig {
  sidebarVisible: boolean;
  showBack?: boolean;
  onToggleSidebar: () => void;
  tool: Panel | null;
  onToggleTool: (panel: Panel) => void;
  onOpenTerminal?: () => void;
  onOpenFiles?: () => void;
}

function toAppMenuActions(items: HeaderMenuItem[]): { actions: MenuAction[]; handlers: Map<string, () => void> } {
  const handlers = new Map<string, () => void>();
  let nextId = 0;
  const mapItem = (item: HeaderMenuItem): MenuAction => {
    const id = `m-${nextId++}`;
    if (item.onPress) handlers.set(id, item.onPress);
    return {
      id,
      title: item.title,
      ...(item.subtitle ? { subtitle: item.subtitle } : {}),
      image: item.icon.sf,
      ...(item.destructive ? { attributes: { destructive: true } } : {}),
      ...(item.children?.length ? { subactions: item.children.map(mapItem) } : {}),
    };
  };
  const groups: HeaderMenuItem[][] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last[0]!.section === item.section) last.push(item);
    else groups.push([item]);
  }
  return {
    actions: groups.map((group, index) => ({
      id: `section-${index}`,
      title: "",
      displayInline: true,
      subactions: group.map(mapItem),
    })),
    handlers,
  };
}

function HeaderIconButton({
  active = false,
  accessibilityLabel,
  onPress,
  children,
}: {
  active?: boolean;
  accessibilityLabel: string;
  onPress: () => void;
  children: React.ReactNode;
}) {
  return (
    <PadSpringPressable
      onPress={() => {
        haptics.selection();
        onPress();
      }}
      accessibilityRole="button"
      accessibilityState={active ? { selected: true } : undefined}
      accessibilityLabel={accessibilityLabel}
      hitSlop={4}
      style={{
        width: 32,
        height: 32,
        borderRadius: radius.control,
        borderCurve: "continuous",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: active ? colors.accentSoft : "transparent",
      }}
    >
      <PadActiveBounce active={active}>{children}</PadActiveBounce>
    </PadSpringPressable>
  );
}

/**
 * Single-row 46pt session header rendered exclusively in iPad's split rail workspace.
 * Aligns pixel-for-pixel with `PadSidebarHeader` and the left rail's active icon pill.
 */
export const PadSessionHeader = memo(function PadSessionHeader({
  config,
  summary,
  title,
  cwdName,
  branch,
  online,
  started,
  hasSubagents,
  subagentsLive,
  subagentsLabel,
  hasSwarm = false,
  swarmLive = false,
  onOpenSwarm,
  hasMcpToolbar,
  mcpAppsCount,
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
  hasSwarm?: boolean;
  swarmLive?: boolean;
  onOpenSwarm?: () => void;
  hasMcpToolbar: boolean;
  mcpAppsCount: number;
  moreMenuItems: HeaderMenuItem[];
  onOpenOutline: () => void;
  onOpenScreen?: () => void;
}) {
  const { t, pick } = useLocale();
  const contentWidth = useContentWidth();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const headerWidth = measuredWidth ?? (contentWidth > 0 ? contentWidth : null);
  // Every inline action is already present in `moreMenuItems`, so narrow widths collapse
  // progressively without duplicating entries inside the overflow menu.
  const density: "compact" | "medium" | "full" =
    headerWidth === null
      ? "full"
      : headerWidth < 370
        ? "compact"
        : headerWidth < 620
          ? "medium"
          : "full";
  const showPrimaryActions = density !== "compact";
  const showSecondaryActions = density === "full";
  const showBranch = headerWidth === null || headerWidth >= 360;
  const paneMenu = useMemo(() => toAppMenuActions(moreMenuItems), [moreMenuItems]);
  const handleOpenScreen = onOpenScreen ?? (() => router.push("/screen"));
  const dot = sessionDot(summary);

  return (
    <View
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.width);
        if (next > 0) setMeasuredWidth((prev) => (prev === next ? prev : next));
      }}
      style={{
        minHeight: 46,
        paddingHorizontal: 10,
        paddingVertical: 5,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        overflow: "hidden",
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.separator,
        backgroundColor: colors.plain,
      }}
    >
      <PadSpringPressable
        onPress={() => {
          haptics.selection();
          config.onToggleSidebar();
        }}
        accessibilityRole="button"
        accessibilityState={config.showBack ? undefined : { expanded: config.sidebarVisible }}
        accessibilityLabel={config.showBack ? pick({ zh: "返回会话列表", en: "Back to sessions", ja: "セッション一覧に戻る" }) : t("nav.sessions")}
        hitSlop={4}
        style={{
          width: 32,
          height: 32,
          flexShrink: 0,
          borderRadius: radius.control,
          borderCurve: "continuous",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {config.showBack ? (
          <Icon sf="chevron.left" md="arrow_back" size={17} color={colors.accent} weight="semibold" />
        ) : (
          <Icon sf="sidebar.left" md="view_sidebar" size={16} color={config.sidebarVisible ? colors.secondaryLabel : colors.accent} />
        )}
      </PadSpringPressable>
      <View style={{ flexShrink: 0 }}>
        <AgentTile agent={summary.agent} size={24} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
          {dot.marked ? <StatusDot color={dot.color} /> : null}
          <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, flexShrink: 1 }]}>
            {cwdName}
          </Text>
          {branch && showBranch ? <BranchTag branch={branch} max={density === "compact" ? 12 : 18} own={!!summary.worktree} /> : null}
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
        {showPrimaryActions ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
            {online ? (
              density === "full" ? (
                <PadSpringPressable
                  onPress={() => {
                    haptics.selection();
                    handleOpenScreen();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={pick({ zh: "打开远程屏幕", en: "Remote screen", ja: "リモート画面" })}
                  hitSlop={4}
                  style={{
                    height: 30,
                    paddingHorizontal: 9,
                    borderRadius: radius.control,
                    borderCurve: "continuous",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    backgroundColor: colors.fill,
                  }}
                >
                  <Icon sf="display" md="desktop_windows" size={13} color={colors.label} />
                  <Text style={[type.caption, { color: colors.label, fontWeight: "600" }]}>{t("nav.screen")}</Text>
                </PadSpringPressable>
              ) : (
                <HeaderIconButton
                  accessibilityLabel={pick({ zh: "打开远程屏幕", en: "Remote screen", ja: "リモート画面" })}
                  onPress={handleOpenScreen}
                >
                  <Icon sf="display" md="desktop_windows" size={15} color={colors.secondaryLabel} />
                </HeaderIconButton>
              )
            ) : null}
            {(["changes", "preview"] as const).map((panel) => {
              const active = config.tool === panel;
              return (
                <HeaderIconButton
                  key={panel}
                  active={active}
                  accessibilityLabel={panel === "changes" ? t("nav.changes") : t("nav.ports")}
                  onPress={() => config.onToggleTool(panel)}
                >
                  <Icon
                    sf={panel === "changes" ? "plus.forwardslash.minus" : "globe"}
                    md={panel === "changes" ? "difference" : "language"}
                    size={15}
                    color={active ? colors.accent : colors.secondaryLabel}
                  />
                </HeaderIconButton>
              );
            })}
            {config.onOpenTerminal ? (
              <HeaderIconButton
                active={config.tool === "terminal"}
                accessibilityLabel={t("nav.terminals")}
                onPress={() => {
                  if (config.tool === "terminal") config.onToggleTool("terminal");
                  else config.onOpenTerminal?.();
                }}
              >
                <Icon
                  sf="terminal"
                  md="terminal"
                  size={15}
                  color={config.tool === "terminal" ? colors.accent : colors.secondaryLabel}
                />
              </HeaderIconButton>
            ) : null}
          </View>
        ) : null}
        {showSecondaryActions ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
            {started ? (
              <HeaderIconButton accessibilityLabel={t("session.outline")} onPress={onOpenOutline}>
                <Icon sf="magnifyingglass" md="search" size={15} color={colors.secondaryLabel} />
              </HeaderIconButton>
            ) : null}
            {hasSubagents ? (
              <HeaderIconButton
                accessibilityLabel={subagentsLabel}
                onPress={() => router.push({ pathname: "/session/[id]/agents", params: { id: summary.id } })}
              >
                <Icon
                  sf="square.stack.3d.up"
                  md="layers"
                  size={15}
                  color={subagentsLive ? colors.running : colors.secondaryLabel}
                />
              </HeaderIconButton>
            ) : null}
            {hasSwarm && onOpenSwarm ? (
              <HeaderIconButton
                accessibilityLabel={pick({ zh: "Swarm 看板", en: "Swarm Board", ja: "Swarm ボード" })}
                onPress={onOpenSwarm}
              >
                <Icon
                  sf="hexagon"
                  md="hub"
                  size={15}
                  color={swarmLive ? colors.running : colors.secondaryLabel}
                />
              </HeaderIconButton>
            ) : null}
            {hasMcpToolbar ? (
              <HeaderIconButton
                accessibilityLabel={pick({ zh: `MCP 应用 (${mcpAppsCount})`, en: `MCP Apps (${mcpAppsCount})`, ja: `MCP アプリ (${mcpAppsCount})` })}
                onPress={() => router.push({ pathname: "/session/[id]/mcp", params: { id: summary.id } })}
              >
                <Icon sf="puzzlepiece.extension" md="extension" size={15} color={colors.secondaryLabel} />
              </HeaderIconButton>
            ) : null}
          </View>
        ) : null}
        <AppMenu
          actions={paneMenu.actions}
          shouldOpenOnLongPress={false}
          onOpenMenu={() => haptics.selection()}
          onPressAction={({ nativeEvent }) => {
            paneMenu.handlers.get(nativeEvent.event)?.();
          }}
        >
          <View
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "更多", en: "More", ja: "その他" })}
            hitSlop={4}
            style={{ width: 32, height: 32, borderRadius: radius.control, borderCurve: "continuous", alignItems: "center", justifyContent: "center" }}
          >
            <Icon sf="ellipsis" md="more_vert" size={16} color={colors.secondaryLabel} />
          </View>
        </AppMenu>
      </View>
    </View>
  );
});
