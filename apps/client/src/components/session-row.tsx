import type { SessionSummary } from "@linkshell/wire";
import { router } from "expo-router";
import { memo, useRef } from "react";
import { Platform, StyleSheet, View, type ColorValue } from "react-native";
import { Text } from "@/components/fixed-text";
import { activityText, plainPreview, sessionTitle, needsUserInput } from "@/lib/describe";
import { useClockValue } from "@/lib/use-now";
import { RelativeTime } from "./relative-time";
import { baseName } from "@/lib/format";
import { BranchTag } from "./branch-tag";
import { agentLook } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { listLayout, mono, radius, type } from "@/theme/type";
import { AgentTile } from "./agent-tile";
import { Icon } from "./icon";
import { PressableFeedback, PressedWash } from "./pressable-feedback";
import { AppMenu, OwnedFloatingMenu, type FloatingMenuHandle } from "./app-menu";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { useActionsFor } from "@/lib/client";
import { useComputers } from "@/lib/computers";
import { confirmDelete, renameSession, toggleArchived } from "@/lib/session-actions";
import {
  clearSessionSnooze,
  isSessionSnoozed,
  snoozeSession,
  toggleSessionPinned,
  usePinnedSessionIds,
  useSnoozedSessions,
} from "@/lib/session-attention";
import { showToast } from "@/lib/toast";
import { useSessionDraftIndicators } from "@/lib/use-composer-draft";
import { StatusDot, sessionDot } from "./status";

/** The agent tile beside a row's title. */
const ICON = 20;
export const SIDEBAR_ROW_HEIGHT = 40;

export type RowPosition = "first" | "middle" | "last" | "only";

export function positionOf(index: number, count: number): RowPosition {
  if (count === 1) return "only";
  if (index === 0) return "first";
  return index === count - 1 ? "last" : "middle";
}

export function openSession(sessionId: string, computerKey?: string) {
  if (computerKey) {
    useComputers.getState().select(computerKey);
  }
  router.push({
    pathname: "/session/[id]",
    params: computerKey ? { id: sessionId, computerKey } : { id: sessionId },
  });
}

/** Agent tile with a status badge in its corner. */
export function SessionAvatar({ session, size = 36, surface = colors.background, reachable = true }: {
  session: SessionSummary;
  size?: number;
  /** What the row sits on: the status dot's ring is cut out of it. */
  surface?: ColorValue;
  reachable?: boolean;
}) {
  const dot = sessionDot(session, reachable);
  return (
    <View style={{ width: size, height: size }}>
      <AgentTile agent={session.agent} size={size} dimmed={!reachable || session.state === "offline"} />
      {dot.marked ? (
        <View
          style={{
            position: "absolute",
            right: size < 28 ? -4 : -3,
            bottom: size < 28 ? -4 : -3,
            padding: size < 28 ? 1.5 : 2,
            // A ring round the status dot: a circle, like the dot.
            borderRadius: 999,
            backgroundColor: surface,
          }}
        >
          <StatusDot color={dot.color} />
        </View>
      ) : null}
    </View>
  );
}

function UserInputBadge() {
  const { pick } = useLocale();
  return (
    <View style={{ backgroundColor: colors.waitingSoft, borderRadius: radius.chip, borderCurve: "continuous", paddingHorizontal: 8, paddingVertical: 3 }}>
      <Text style={[type.caption, { color: colors.waiting, fontWeight: "600" }]}>{pick({ zh: "等你回答", en: "Question", ja: "回答待ち" })}</Text>
    </View>
  );
}

/** A handoff session's current driver, as a small glyph beside the time. */
function DriverGlyph({ session }: { session: SessionSummary }) {
  if (session.driver !== "desktop" && session.driver !== "remote") return null;
  const phone = session.driver === "remote";
  return (
    <Icon
      sf={phone ? "iphone" : "laptopcomputer"}
      md={phone ? "smartphone" : "laptop_mac"}
      size={12}
      color={colors.tertiaryLabel}
    />
  );
}

/**
 * A session in a grouped list, in two lines: what it is and when, then where
 * it lives and what it last said (or is doing now). The tile says which agent.
 */
export function ListRow({
  leading,
  title,
  titleMono = false,
  time,
  titleTag,
  accessory,
  project,
  branch,
  detail,
  detailColor = colors.secondaryLabel,
  trailingDetail,
  trailingColor = colors.tertiaryLabel,
  warn = false,
  position,
  onPress,
  accessibilityLabel,
  menu,
  selected = false,
  sidebar = false,
  swiping = false,
}: {
  leading: React.ReactNode;
  title: string;
  titleMono?: boolean;
  time: React.ReactNode;
  /** Sits right after the title (a project's branch). */
  titleTag?: React.ReactNode;
  accessory?: React.ReactNode;
  project?: string;
  /** The worktree branch the session works in, after the project. */
  branch?: string;
  detail?: string;
  detailColor?: ColorValue;
  /** Subtle right-aligned metadata on line 2 (e.g. computer name in All-Computers view). */
  trailingDetail?: string;
  trailingColor?: ColorValue;
  warn?: boolean;
  position: RowPosition;
  onPress: () => void;
  accessibilityLabel: string;
  /** Long-press actions. */
  menu?: RowMenuItem[];
  selected?: boolean;
  sidebar?: boolean;
  swiping?: boolean;
}) {
  const floating = useRef<FloatingMenuHandle>(null);
  const nativeMenu = Platform.OS === "ios" && !!menu?.length;
  const menuProps = menu?.length ? {
    actions: menu.map((item, index) => ({
      id: String(index), title: item.title, image: item.icon.sf, attributes: { destructive: item.destructive },
    })),
    onPressAction: ({ nativeEvent }: { nativeEvent: { event: string } }) => menu[Number(nativeEvent.event)]?.onPress(),
  } : undefined;
  const bottom = position === "last" || position === "only";
  const highlightRadius = swiping ? 0 : radius.control;
  const content = (pressed: boolean) => sidebar ? (
    <View style={{
      flexDirection: "row", alignItems: "center", minHeight: SIDEBAR_ROW_HEIGHT, gap: 8, paddingHorizontal: 8,
      borderRadius: highlightRadius, borderCurve: "continuous",
      backgroundColor: selected ? colors.accentSoft : "transparent",
    }}>
      <PressedWash pressed={pressed} style={{ borderRadius: highlightRadius }} />
      {leading}
      <Text numberOfLines={1} style={[type.subhead, { flex: 1, minWidth: 0, fontWeight: selected ? "600" : "400", color: colors.label }]}>
        {title.replace(/\s+/g, " ")}
      </Text>
      {accessory}
      {trailingDetail ? (
        <Text numberOfLines={1} ellipsizeMode="middle" style={[type.caption2, { maxWidth: "22%", color: colors.tertiaryLabel }]}>
          {trailingDetail}
        </Text>
      ) : null}
    </View>
  ) : (
    <View style={{ backgroundColor: selected ? colors.accentSoft : colors.background }}>
      <PressedWash pressed={pressed} />
      <View style={{ paddingVertical: 12, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
          <View style={{ width: listLayout.icon, alignItems: "center" }}>{leading}</View>
          <Text
            numberOfLines={1}
            style={[
              titleMono ? { fontFamily: mono, fontSize: 15, lineHeight: 21 } : type.callout,
              { flex: 1, minWidth: 0, fontWeight: titleMono ? "400" : "600", color: colors.label },
            ]}
          >
            {title}
          </Text>
          {titleTag ? <View style={{ flexShrink: 1, flexDirection: "row", minWidth: 0, maxWidth: "35%" }}>{titleTag}</View> : null}
          {accessory}
          {time ? <Text numberOfLines={1} style={[type.caption, { maxWidth: "30%", color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{time}</Text> : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: listLayout.icon + listLayout.gap }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
            {warn ? <Icon sf="exclamationmark.triangle.fill" md="warning" size={12} color={colors.danger} /> : null}
            {branch ? (
              // Project, then the branch as a chip: on the line the project already has.
              <>
                {project ? <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, maxWidth: "40%", color: colors.secondaryLabel, fontWeight: "500" }]}>{project}</Text> : null}
                <BranchTag branch={branch} own />
                <Text numberOfLines={1} style={[type.footnote, { flex: 1, minWidth: 0, color: detailColor }]}>
                  {detail ? <Text style={{ color: colors.tertiaryLabel }}>{"· "}</Text> : null}
                  {detail}
                </Text>
              </>
            ) : (
              <Text numberOfLines={1} style={[type.footnote, { flex: 1, minWidth: 0, color: detailColor }]}>
                {project ? <Text style={{ color: colors.secondaryLabel, fontWeight: "500" }}>{project}</Text> : null}
                {project && detail ? <Text style={{ color: colors.tertiaryLabel }}>{" · "}</Text> : null}
                {detail}
              </Text>
            )}
          </View>
          {trailingDetail ? (
            <Text
              numberOfLines={1}
              ellipsizeMode="middle"
              style={[type.caption, { flexShrink: 0, maxWidth: "34%", color: trailingColor }]}
            >
              {trailingDetail}
            </Text>
          ) : null}
        </View>
      </View>
      {bottom ? null : (
        <View
          style={{ position: "absolute", left: listLayout.icon + listLayout.gap, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }}
        />
      )}
    </View>
  );
  // Keep the accessible tap target outside the native menu button. UIKit
  // owns the menu on iOS. Keep onLongPress on both platforms so Pressability
  // suppresses the tap on release. Only Android mounts the floating handle.
  const row = (
    <PressableFeedback
      onPress={onPress}
      onLongPress={menuProps ? () => floating.current?.open() : undefined}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={accessibilityLabel}
      accessibilityActions={nativeMenu ? menu?.map((item, i) => ({ name: String(i), label: item.title })) : undefined}
      onAccessibilityAction={nativeMenu ? (event) => menu?.[Number(event.nativeEvent.actionName)]?.onPress() : undefined}
    >
      {({ pressed }) => nativeMenu && menuProps ? (
        <AppMenu {...menuProps} shouldOpenOnLongPress>
          {content(pressed)}
        </AppMenu>
      ) : content(pressed)}
    </PressableFeedback>
  );
  if (nativeMenu || !menuProps) return row;
  return (
    <OwnedFloatingMenu handle={floating} previewBackground={colors.background} {...menuProps}>
      {row}
    </OwnedFloatingMenu>
  );
}

interface RowMenuItem {
  title: string;
  icon: { sf: import("./icon").IconProps["sf"]; md: import("./icon").IconProps["md"] };
  destructive?: boolean;
  onPress: () => void;
}

export const SessionRow = memo(function SessionRow({
  session,
  computerKey,
  computerName,
  position = "only",
  showProject = true,
  onPress,
  selected = false,
  sidebar = false,
  swiping = false,
  pinned: pinnedProp,
  snoozed: snoozedProp,
}: {
  session: SessionSummary;
  computerKey?: string;
  computerName?: string;
  position?: RowPosition;
  showProject?: boolean;
  onPress?: () => void;
  selected?: boolean;
  sidebar?: boolean;
  swiping?: boolean;
  pinned?: boolean;
  snoozed?: boolean;
}) {
  const look = agentLook(session.agent);
  const running = session.state === "running";
  const failed = session.state === "error";
  const pinnedIds = usePinnedSessionIds(pinnedProp === undefined);
  const snoozedMap = useSnoozedSessions(snoozedProp === undefined);
  const pinned = pinnedProp ?? pinnedIds.includes(session.id);
  const snoozed = useClockValue(
    (now) => snoozedProp ?? isSessionSnoozed(session, now, snoozedMap),
    snoozedProp === undefined && !!snoozedMap[session.id],
  );
  const { hasDraft, hasQuotes } = useSessionDraftIndicators(session.id, computerKey);
  // A session in a worktree belongs to the project the worktree was made from.
  const project = showProject ? baseName(session.worktree?.source ?? session.cwd) : undefined;
  const branch = session.worktree?.branch;
  const title = sessionTitle(session);
  const actions = useActionsFor(computerKey);
  const { pick } = useLocale();
  const menu: RowMenuItem[] = [
    {
      title: pinned ? pick({ zh: "取消置顶", en: "Unpin", ja: "ピン留めを外す" }) : pick({ zh: "置顶会话", en: "Pin", ja: "ピン留め" }),
      icon: pinned ? { sf: "pin.slash", md: "push_pin" } : { sf: "pin.fill", md: "push_pin" },
      onPress: () => {
        haptics.selection();
        const nextPinned = toggleSessionPinned(session.id);
        showToast({
          id: `pin:${session.id}`,
          message: nextPinned
            ? pick({ zh: "已置顶会话", en: "Session pinned", ja: "セッションをピン留めしました" })
            : pick({ zh: "已取消置顶", en: "Session unpinned", ja: "ピン留めを解除しました" }),
          durationMs: 2200,
        });
      },
    },
    ...(!session.archived
      ? [
          snoozed
            ? {
                title: pick({ zh: "取消稍后提醒", en: "Cancel Snooze", ja: "あとでを解除" }),
                icon: { sf: "bell.fill", md: "notifications_active" } as const,
                onPress: () => {
                  haptics.selection();
                  clearSessionSnooze(session.id);
                },
              }
            : {
                title: pick({ zh: "稍后处理（1 小时）", en: "Snooze for 1 Hour", ja: "あとで（1 時間）" }),
                icon: { sf: "clock", md: "schedule" } as const,
                onPress: () => {
                  haptics.selection();
                  snoozeSession(session.id, 3600_000);
                  showToast({
                    id: `snooze:${session.id}`,
                    message: pick({ zh: "已移至稍后处理（1 小时）", en: "Snoozed for 1 hour", ja: "1 時間スヌーズしました" }),
                    action: {
                      label: pick({ zh: "撤销", en: "Undo", ja: "元に戻す" }),
                      onAction: () => clearSessionSnooze(session.id),
                    },
                  });
                },
              },
        ]
      : []),
    { title: pick({ zh: "重命名", en: "Rename", ja: "名前を変更" }), icon: { sf: "pencil", md: "edit" }, onPress: () => renameSession(session, computerKey) },
    {
      title: session.archived ? pick({ zh: "取消归档", en: "Unarchive", ja: "アーカイブ解除" }) : pick({ zh: "归档", en: "Archive", ja: "アーカイブ" }),
      icon: session.archived ? { sf: "tray.and.arrow.up", md: "unarchive" } : { sf: "archivebox", md: "archive" },
      onPress: () => void toggleArchived(session, actions),
    },
    { title: pick({ zh: "删除", en: "Delete", ja: "削除" }), icon: { sf: "trash", md: "delete" }, destructive: true, onPress: () => confirmDelete(session, actions) },
  ];
  const detail = running
    ? activityText(session.activity)
    : failed
      ? session.preview
        ? plainPreview(session.preview)
        : pick({ zh: "上一轮出错了", en: "Last turn failed", ja: "前回のターンでエラー" })
      : session.preview
        ? plainPreview(session.preview)
        : undefined;
  return (
    <ListRow
      selected={selected}
      sidebar={sidebar}
      swiping={swiping}
      leading={<SessionAvatar session={session} size={sidebar ? 16 : ICON} surface={sidebar ? colors.inset : colors.background} />}
      title={title}
      time={<RelativeTime at={session.updatedAt} />}
      accessory={
        sidebar ? (
          pinned ? <Icon sf="pin.fill" md="push_pin" size={11} color={colors.accent} />
            : hasDraft || hasQuotes ? <Icon sf="pencil" md="edit" size={12} color={colors.secondaryLabel} />
            : snoozed ? <Icon sf="clock.fill" md="schedule" size={11} color={colors.tertiaryLabel} /> : null
        ) : needsUserInput(session) ? (
          <UserInputBadge />
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {hasDraft || hasQuotes ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingHorizontal: 6,
                  paddingVertical: 1.5,
                  borderRadius: radius.chip,
                  borderCurve: "continuous",
                  backgroundColor: colors.fill,
                }}
              >
                <Icon
                  sf={hasQuotes && !hasDraft ? "quote.opening" : "pencil"}
                  md={hasQuotes && !hasDraft ? "format_quote" : "edit"}
                  size={10}
                  color={colors.secondaryLabel}
                />
                <Text style={[type.caption2, { color: colors.secondaryLabel, fontWeight: "600" }]}>
                  {hasQuotes && !hasDraft
                    ? pick({ zh: "引用", en: "Quote", ja: "引用" })
                    : pick({ zh: "草稿", en: "Draft", ja: "下書き" })}
                </Text>
              </View>
            ) : null}
            {pinned ? <Icon sf="pin.fill" md="push_pin" size={11} color={colors.accent} /> : null}
            {snoozed ? <Icon sf="clock.fill" md="schedule" size={11} color={colors.tertiaryLabel} /> : null}
            <DriverGlyph session={session} />
          </View>
        )
      }
      project={project}
      branch={branch}
      detail={detail ?? (project || branch ? undefined : look.name)}
      detailColor={running ? colors.running : failed ? colors.danger : colors.secondaryLabel}
      trailingDetail={computerName}
      position={position}
      onPress={onPress ?? (() => openSession(session.id, computerKey))}
      accessibilityLabel={[title, computerName, project, look.name, detail].filter(Boolean).join(pick({ zh: "，", en: ", ", ja: "、" }))}
      menu={menu}
    />
  );
});
