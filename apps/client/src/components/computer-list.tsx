import { useMemo, type ReactNode } from "react";
import { router, useIsFocused } from "expo-router";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { LinkDot } from "./status";
import { PressableFeedback } from "./pressable-feedback";
import { ComputerArt } from "./computer-art";
import { ComputerSwipe, computerRemovable } from "./computer-swipe";
import { Text } from "./fixed-text";
import { Icon, type IconProps } from "./icon";
import { AppMenu } from "./app-menu";
import { computerAddress, computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { computerDescription, computerProfile } from "@/lib/computer-profile";
import { useClient, useConnection, usePooledComputerStatuses, useRetainedComputers } from "@/lib/client";
import { listComputers, useComputers } from "@/lib/computers";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { localText } from "@/lib/locale-text";
import { metricPercent, useMachineMetrics } from "@/lib/machine-metrics";
import { NEW_SESSION } from "./new-session-action";
import { type } from "@/theme/type";

export type ComputerAction = "/screen" | "/new" | "/ports" | "/computer-details" | "/connect" | "/unlock" | "reconnect";

/**
 * What a computer's row offers at its trailing edge: the two things done most (its screen, a new
 * session) and a menu with the rest, so a row is never four unlabelled glyphs in a line. An
 * unreachable computer shows its one way back instead.
 */
function RowActions({ name, online, locked, connecting, onAction, onRename, onRemove }: {
  name: string;
  online: boolean;
  locked: boolean;
  connecting: boolean;
  onAction: (action: ComputerAction) => void;
  onRename: () => void;
  onRemove?: () => void;
}) {
  const { t, pick } = useLocale();
  const button = (action: ComputerAction, label: string, icon: Pick<IconProps, "sf" | "md">) => (
    <Pressable accessibilityRole="button" accessibilityLabel={`${name} · ${label}`}
      onPress={() => { haptics.selection(); onAction(action); }}
      style={({ pressed }) => [styles.action, { opacity: pressed ? 0.5 : 1 }]}>
      <Icon {...icon} size={ACTION_GLYPH} color={colors.secondaryLabel} />
    </Pressable>
  );
  const more = [
    ...(online ? [
      { id: "/ports", title: t("nav.ports"), image: "globe" },
      { id: "/computer-details", title: pick({ zh: "主机详情", en: "Details", ja: "詳細" }), image: "info.circle" },
    ] : []),
    { id: "/connect", title: pick({ zh: "连接设置", en: "Connection", ja: "接続設定" }), image: "slider.horizontal.3" },
    { id: "rename", title: pick({ zh: "改名", en: "Rename", ja: "名前を変更" }), image: "pencil" },
    ...(onRemove ? [{ id: "remove", title: pick({ zh: "移除", en: "Remove", ja: "削除" }), image: "trash", attributes: { destructive: true } }] : []),
  ];
  return (
    <View style={styles.actions}>
      {online ? (
        <>
          {button("/screen", t("nav.screen"), { sf: "display", md: "desktop_windows" })}
          {button("/new", NEW_SESSION.label, NEW_SESSION.icon)}
        </>
      ) : locked ? button("/unlock", pick({ zh: "解锁", en: "Unlock", ja: "ロック解除" }), { sf: "lock.open", md: "lock_open" })
        : connecting ? <View style={styles.action}><ActivityIndicator size="small" color={colors.secondaryLabel} /></View>
        : button("reconnect", t("connection.reconnect"), { sf: "arrow.clockwise", md: "refresh" })}
      <AppMenu title={name} onOpenMenu={haptics.selection} actions={more}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "rename") onRename();
          else if (nativeEvent.event === "remove") onRemove?.();
          else onAction(nativeEvent.event as ComputerAction);
        }}>
        <View accessible accessibilityRole="button" accessibilityLabel={`${name} · ${pick({ zh: "更多", en: "More", ja: "その他" })}`} style={styles.action}>
          <Icon sf="ellipsis" md="more_horiz" size={ACTION_GLYPH} color={colors.secondaryLabel} />
        </View>
      </AppMenu>
    </View>
  );
}

const ACTION_GLYPH = 19;
/** The device picture's column and the gap to the text: the separator starts where the name does. */
const ART_WIDTH = 40;
const ART_GAP = 12;

const styles = StyleSheet.create({
  // The last glyph's edge, not its 44 pt target, sits on the page margin.
  actions: { flexDirection: "row", alignItems: "center", marginRight: -(44 - ACTION_GLYPH) / 2 },
  action: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  metricsSlot: { height: type.caption.lineHeight },
});

/** The selected computer's load in one line, for the tab: the figures the details page opens with. */
function MetricsLine() {
  const { metrics } = useMachineMetrics();
  if (!metrics) return null;
  const figure = (value: number | null) => (value == null ? undefined : `${Math.round(value)}%`);
  const parts = [
    ["CPU", figure(metrics.cpu.usage)],
    [localText({ zh: "内存", en: "Memory", ja: "メモリ" }), figure(metricPercent(metrics.memory.usedBytes, metrics.memory.totalBytes))],
    [localText({ zh: "磁盘", en: "Disk", ja: "ディスク" }), metrics.disk ? figure(metricPercent(metrics.disk.usedBytes, metrics.disk.totalBytes)) : undefined],
  ].filter((part): part is [string, string] => part[1] !== undefined);
  if (!parts.length) return null;
  return (
    <Text numberOfLines={1} style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
      {parts.map(([label, value]) => `${label} ${value}`).join("   ")}
    </Text>
  );
}

export function ComputerList({
  onSelect,
  showAllOption = false,
  allSelected = false,
  onSelectAll,
  onAction,
  emptyState,
}: {
  onAction?: (key: string, action: ComputerAction) => void;
  emptyState?: ReactNode;
  onSelect: (key: string) => void;
  showAllOption?: boolean;
  allSelected?: boolean;
  onSelectAll?: () => void;
}) {
  const { locale, pick, t } = useLocale();
  const names = useComputerNames((s) => s.names);
  const saved = useComputers((s) => s.saved);
  const live = useComputers((s) => s.live);
  const lanHosts = useComputers((s) => s.lanHosts);
  const relayStatus = useComputers((s) => s.relayStatus);
  const computers = useMemo(() => listComputers({ saved, live, lanHosts }), [saved, live, lanHosts]);
  const inTab = onAction !== undefined;
  const focused = useIsFocused();
  useRetainedComputers(computers, inTab && focused, "keepAlive");
  const surface = inTab ? colors.background : colors.sheet;
  const current = useConnection().computer.key;
  const status = useClient((s) => s.status);
  const machine = useClient((s) => s.machine);
  const pooledStatuses = usePooledComputerStatuses();
  const renameCopy = pick({ zh: "改名", en: "Rename", ja: "名前を変更" });
  const onlineCount = useMemo(
    () =>
      computers.filter((computer) => {
        const pooled = pooledStatuses[computer.key];
        if (computer.key === current) return status === "online";
        if (pooled) return pooled.status === "online";
        if (computer.kind === "relay") return relayStatus[computer.gateway] === "online" && computer.machine.online;
        return false;
      }).length,
    [computers, pooledStatuses, current, status, relayStatus],
  );
  if (computers.length === 0 && emptyState) return emptyState;
  return (
    <View>
      {/* The same 36 pt line the other tabs keep their scope on, so the first row starts at one height on all three. */}
      <View style={{ minHeight: 36, justifyContent: "center", marginTop: inTab ? 2 : 0 }}>
        <Text style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
          {inTab ? pick({
            zh: `共 ${computers.length} 台 · ${onlineCount} 台在线`,
            en: `${onlineCount} of ${computers.length} online`,
            ja: `${computers.length} 台中 ${onlineCount} 台オンライン`,
          }) : pick({
            zh: `可访问的电脑 · ${computers.length} 台`,
            en: `Your computers · ${computers.length}`,
            ja: `コンピュータ · ${computers.length} 台`,
          })}
        </Text>
      </View>
      {showAllOption && onSelectAll && computers.length > 1 ? (
        <View style={{ marginBottom: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: allSelected }}
            accessibilityLabel={pick({
              zh: `所有电脑，${onlineCount} 台在线，共 ${computers.length} 台`,
              en: `All computers, ${onlineCount} of ${computers.length} online`,
              ja: `すべてのコンピュータ、${computers.length} 台中 ${onlineCount} 台オンライン`,
            })}
            onPress={() => {
              haptics.selection();
              onSelectAll();
            }}
            style={({ pressed }) => ({
              minHeight: 62,
              paddingVertical: 10,
              flexDirection: "row",
              alignItems: "center",
              gap: ART_GAP,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <View style={{ width: ART_WIDTH, height: 38, alignItems: "center", justifyContent: "center" }}>
              <Icon sf="rectangle.stack" md="devices" size={24} color={colors.secondaryLabel} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>
                {pick({ zh: "所有电脑", en: "All computers", ja: "すべての PC" })}
              </Text>
              <Text numberOfLines={1} style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
                {pick({
                  zh: `${computers.length} 台电脑的会话 · ${onlineCount} 台在线`,
                  en: `Sessions from ${computers.length} computers · ${onlineCount} online`,
                  ja: `${computers.length} 台のセッション · ${onlineCount} 台オンライン`,
                })}
              </Text>
            </View>
            {allSelected ? <Icon sf="checkmark" md="check" size={16} weight="semibold" color={colors.accent} /> : null}
          </Pressable>
          <View style={{ marginLeft: ART_WIDTH + ART_GAP, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
        </View>
      ) : null}
      {computers.map((computer, index) => {
        const isCurrent = current === computer.key;
        // With a single computer "all" is not offered, so the current computer is the selection.
        const selected = isCurrent && !(allSelected && computers.length > 1);
        const pooled = pooledStatuses[computer.key];
        const liveStatus = isCurrent ? status : pooled?.status;
        const liveMachine = isCurrent ? machine : pooled?.machine;
        const name = computerDisplayName(computer, names);
        const gateway = computer.kind === "relay" ? relayStatus[computer.gateway] : undefined;
        const online =
          liveStatus !== undefined
            ? liveStatus === "online"
            : computer.kind === "relay" && gateway === "online" && computer.machine.online;
        const locked =
          liveStatus !== undefined
            ? liveStatus === "locked"
            : computer.kind === "relay" && computer.machine.locked;
        const connecting = liveStatus === "connecting" || liveStatus === "reconnecting";
        const label = locked
          ? pick({ zh: "需要密码", en: "Locked", ja: "ロック中" })
          : online
            ? selected
              ? t("connection.online")
              : pick({ zh: "在线", en: "Online", ja: "オンライン" })
            : connecting
              ? t(liveStatus === "reconnecting" ? "connection.reconnecting" : "connection.connecting")
              : computer.lanReachable
                ? pick({ zh: "局域网可达", en: "On LAN", ja: "LAN で検出" })
                : liveStatus === undefined && (computer.kind === "direct" || gateway !== "online")
                  ? pick({ zh: "待确认", en: "Unconfirmed", ja: "未確認" })
                  : t("connection.offline");
        const profile = computerProfile(computer, saved.profiles?.[computer.key], liveMachine);
        const description = computerDescription(profile, locale);
        const subtitle = !inTab ? description : computer.kind === "direct"
          ? computerAddress(computer.url) || t("connection.lanDirect")
          : profile.hardwareModel?.family || description || t("connection.gatewayRelay");
        const rename = () => router.push({ pathname: "/rename-computer", params: { computer: computer.key } });
        return (
          <View key={computer.key}>
            {index > 0 ? (
              <View style={{ marginLeft: ART_WIDTH + ART_GAP, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
            ) : null}
            <ComputerSwipe
              computer={computer}
              name={name}
              inset={false}
              enabled={(inTab || !isCurrent) && computerRemovable(computer, online)}
              background={surface}
            >
              {(remove) => (
                <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: surface }}>
                  <PressableFeedback
                    outerStyle={{ flex: 1, minWidth: 0 }}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityHint={inTab
                      ? selected
                        ? pick({ zh: "查看主机详情", en: "View computer details", ja: "コンピュータの詳細を表示" })
                        : pick({ zh: "切换到这台电脑", en: "Switch to this computer", ja: "この PC に切り替え" })
                      : undefined}
                    accessibilityLabel={[
                      name,
                      subtitle,
                      label,
                      selected ? pick({ zh: "当前电脑", en: "Selected", ja: "選択中" }) : undefined,
                    ]
                      .filter(Boolean)
                      .join(pick({ zh: "，", en: ", ", ja: "、" }))}
                    accessibilityActions={[
                      { name: "rename", label: renameCopy },
                      ...(remove ? [{ name: "remove", label: pick({ zh: "移除", en: "Remove", ja: "削除" }) }] : []),
                    ]}
                    onAccessibilityAction={(e) => {
                      if (e.nativeEvent.actionName === "rename") rename();
                      else if (e.nativeEvent.actionName === "remove") remove?.();
                    }}
                    onLongPress={rename}
                    onPress={() => {
                      haptics.selection();
                      onSelect(computer.key);
                    }}
                    style={{
                      minHeight: inTab ? 68 : 62,
                      paddingVertical: 10,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: ART_GAP,
                      backgroundColor: surface,
                    }}
                  >
                    <ComputerArt profile={profile} width={ART_WIDTH} height={38} />
                    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text numberOfLines={1} ellipsizeMode="middle" style={[type.headline, { flexShrink: 1, color: colors.label }]}>
                          {name}
                        </Text>
                        {/* On the tab the row ends in its actions, so the current computer is marked beside its name. */}
                        {inTab && selected ? <Icon sf="checkmark.circle.fill" md="check_circle" size={15} color={colors.accent} /> : null}
                      </View>
                      {/* One line of state, the same on the tab and in the picker: a green dot only for a live link, a spinner while it is being made. */}
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {online ? <LinkDot health="online" /> : connecting && !onAction ? <LinkDot health="connecting" /> : null}
                        <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: locked ? colors.waiting : colors.secondaryLabel }]}>
                          {online ? subtitle || label : [label, subtitle].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                      {/* Keep the row steady while the first sample loads or the connection recovers. */}
                      {inTab && selected ? (
                        <View style={styles.metricsSlot}>{online ? <MetricsLine /> : null}</View>
                      ) : null}
                    </View>
                    {!inTab && selected ? <Icon sf="checkmark" md="check" size={16} weight="semibold" color={colors.accent} /> : null}
                  </PressableFeedback>
                  {onAction ? (
                    <RowActions name={name} online={!!online} locked={!!locked} connecting={connecting}
                      onAction={(action) => onAction(computer.key, action)} onRename={rename} onRemove={remove} />
                  ) : null}
                </View>
              )}
            </ComputerSwipe>
          </View>
        );
      })}
      {!computers.length ? (
        <Text style={[type.subhead, { padding: 16, textAlign: "center", color: colors.secondaryLabel }]}>
          {pick({
            zh: "还没有电脑，登录同一账号或添加一台电脑。",
            en: "No computers yet. Sign in to the same account or add a computer.",
            ja: "同じアカウントでログインするか、コンピュータを追加してください。",
          })}
        </Text>
      ) : null}
    </View>
  );
}
