import { useMemo, useState, type ReactNode } from "react";
import { router, useIsFocused } from "expo-router";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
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
import { radius, type } from "@/theme/type";

export type ComputerAction = "/screen" | "/new" | "/ports" | "/computer-details" | "/connect" | "/unlock" | "reconnect";

function RowActions({ name, online, locked, connecting, compact, onAction }: {
  name: string;
  online: boolean;
  locked: boolean;
  connecting: boolean;
  compact: boolean;
  onAction: (action: ComputerAction) => void;
}) {
  const { t, pick } = useLocale();
  const details = pick({ zh: "主机详情", en: "Details", ja: "詳細" });
  const ports = t("nav.ports");
  const button = (action: ComputerAction, label: string, icon: Pick<IconProps, "sf" | "md">) => (
    <Pressable accessibilityRole="button" accessibilityLabel={`${name} · ${label}`}
      onPress={() => { haptics.selection(); onAction(action); }}
      style={({ pressed }) => [styles.action, { opacity: pressed ? 0.45 : 0.75 }]}>
      <Icon {...icon} size={18} weight="regular" color={colors.label} />
    </Pressable>
  );
  return (
    <View style={styles.actions}>
      {online ? (
        <>
          {button("/screen", t("nav.screen"), { sf: "display", md: "desktop_windows" })}
          {button("/new", t("session.new"), { sf: "square.and.pencil", md: "edit" })}
          {!compact ? button("/ports", ports, { sf: "globe", md: "language" }) : null}
        </>
      ) : (
        <>
          {locked ? button("/unlock", pick({ zh: "解锁", en: "Unlock", ja: "ロック解除" }), { sf: "lock.open", md: "lock_open" })
            : connecting ? <View style={styles.action}><ActivityIndicator size="small" color={colors.secondaryLabel} /></View>
            : button("reconnect", t("connection.reconnect"), { sf: "arrow.clockwise", md: "refresh" })}
          {button("/connect", pick({ zh: "连接设置", en: "Connection", ja: "接続設定" }), { sf: "slider.horizontal.3", md: "tune" })}
        </>
      )}
      {online && compact ? (
        <AppMenu title={name} onOpenMenu={haptics.selection}
          actions={[{ id: "ports", title: ports, image: "globe" }, { id: "details", title: details, image: "info.circle" }]}
          onPressAction={({ nativeEvent }) => onAction(nativeEvent.event === "ports" ? "/ports" : "/computer-details")}>
          <View accessible accessibilityRole="button" accessibilityLabel={`${name} · ${ports} · ${details}`} style={styles.action}>
            <Icon sf="ellipsis.circle" md="more_horiz" size={18} color={colors.label} />
          </View>
        </AppMenu>
      ) : button("/computer-details", details, { sf: "info.circle", md: "info" })}
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", alignItems: "center", marginRight: -6 },
  action: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
});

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
  const [compact, setCompact] = useState(true);
  const focused = useIsFocused();
  useRetainedComputers(computers, inTab && focused);
  const surface = inTab ? colors.background : colors.sheet;
  const current = useConnection().computer.key;
  const status = useClient((s) => s.status);
  const machine = useClient((s) => s.machine);
  const pooledStatuses = usePooledComputerStatuses();
  const [editing, setEditing] = useState(false);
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
    <View onLayout={inTab ? (event) => setCompact(event.nativeEvent.layout.width < 356) : undefined}>
      <View
        style={{ paddingHorizontal: inTab ? 0 : 8, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
      >
        <Text style={[type.footnote, { flex: 1, color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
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
        {computers.length ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setEditing(!editing)}
            style={({ pressed }) => ({ minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "flex-end", opacity: pressed ? 0.6 : 1 })}
          >
            <Text style={[type.footnote, { color: colors.accent }]}>
              {editing ? pick({ zh: "完成", en: "Done", ja: "完了" }) : pick({ zh: "编辑", en: "Edit", ja: "編集" })}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {showAllOption && onSelectAll && computers.length > 1 && !editing ? (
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
              paddingHorizontal: 8,
              paddingVertical: 10,
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              backgroundColor: pressed ? colors.fill : allSelected ? colors.accentSoft : colors.sheet,
              borderRadius: radius.control,
              borderCurve: "continuous",
            })}
          >
            <View
              style={{
                width: 46,
                height: 38,
                borderRadius: radius.control,
                borderCurve: "continuous",
                backgroundColor: "transparent",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon
                sf="rectangle.stack.fill"
                md="devices"
                size={24}
                color={allSelected ? colors.accent : colors.secondaryLabel}
              />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>
                {pick({ zh: "所有电脑", en: "All computers", ja: "すべての PC" })}
              </Text>
              <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
                {pick({
                  zh: `汇总 ${computers.length} 台电脑的会话`,
                  en: `Sessions from all ${computers.length} computers`,
                  ja: `全 ${computers.length} 台のセッション`,
                })}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "34%" }}>
              {onlineCount > 0 ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.ok }} /> : null}
              {allSelected ? <Icon sf="checkmark" md="check" size={15} color={colors.accent} /> : null}
              <Text
                numberOfLines={1}
                style={[
                  type.footnote,
                  { flexShrink: 1, color: allSelected ? colors.accent : colors.secondaryLabel, fontVariant: ["tabular-nums"] },
                ]}
              >
                {pick({
                  zh: `${onlineCount}/${computers.length} 在线`,
                  en: `${onlineCount}/${computers.length}`,
                  ja: `${onlineCount}/${computers.length}`,
                })}
              </Text>
            </View>
          </Pressable>
          {!allSelected ? (
            <View style={{ marginLeft: 64, marginTop: 4, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
          ) : null}
        </View>
      ) : null}
      {computers.map((computer, index) => {
        const isCurrent = current === computer.key;
        const selected = !allSelected && isCurrent;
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
            {index > 0 && (inTab || (!selected && (allSelected || computers[index - 1]?.key !== current))) ? (
              <View style={{ marginLeft: inTab ? 56 : 64, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
            ) : null}
            <ComputerSwipe
              computer={computer}
              name={name}
              inset={!inTab}
              editing={editing && inTab}
              enabled={(inTab || !isCurrent) && computerRemovable(computer, online)}
              background={surface}
            >
              {(remove) => (
                <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: surface }}>
                  <PressableFeedback
                    outerStyle={{ flex: 1, minWidth: 0 }}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityHint={editing ? renameCopy : inTab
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
                      if (editing) {
                        rename();
                        return;
                      }
                      onSelect(computer.key);
                    }}
                    style={{
                      minHeight: inTab ? 72 : 62,
                      paddingHorizontal: inTab ? 0 : 8,
                      paddingVertical: 10,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      backgroundColor: selected && !inTab ? colors.accentSoft : surface,
                      borderRadius: inTab ? 0 : radius.control,
                      borderCurve: "continuous",
                    }}
                  >
                    <ComputerArt profile={profile} width={inTab ? 40 : 46} height={38} />
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text numberOfLines={1} ellipsizeMode="middle" style={[type.headline, { flexShrink: 1, color: colors.label }]}>
                          {name}
                        </Text>
                        {inTab && selected && !editing ? <Icon sf="checkmark.circle.fill" md="check_circle" size={15} color={colors.accent} /> : null}
                      </View>
                      {inTab && !editing ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          {online ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.ok }} /> : null}
                          <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: locked ? colors.waiting : colors.secondaryLabel }]}>
                            {online ? subtitle : [label, subtitle].filter(Boolean).join(" · ")}
                          </Text>
                        </View>
                      ) : subtitle ? (
                        <Text numberOfLines={inTab ? 1 : 2} ellipsizeMode="middle" style={[type.footnote, { color: colors.secondaryLabel }]}>
                          {subtitle}
                        </Text>
                      ) : null}
                    </View>
                    {!inTab || editing ? <View style={{ flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "34%" }}>
                      {editing ? (
                        <Icon sf="pencil" md="edit" size={16} color={colors.accent} />
                      ) : locked ? (
                        <Icon sf="lock.fill" md="lock" size={13} color={colors.waiting} />
                      ) : connecting ? (
                        <ActivityIndicator size="small" color={colors.secondaryLabel} style={{ width: 14, transform: [{ scale: 0.65 }] }} />
                      ) : selected && !inTab ? (
                        <>
                          {online ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.ok }} /> : null}
                          <Icon sf="checkmark" md="check" size={15} color={colors.accent} />
                        </>
                      ) : online ? (
                        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.ok }} />
                      ) : null}
                      <Text
                        numberOfLines={2}
                        style={[
                          type.footnote,
                          { flexShrink: 1, color: locked ? colors.waiting : selected && !inTab ? colors.accent : colors.secondaryLabel },
                        ]}
                      >
                        {editing ? renameCopy : label}
                      </Text>
                    </View> : null}
                  </PressableFeedback>
                  {onAction && !editing ? (
                    <RowActions name={name} online={!!online} locked={!!locked} compact={compact}
                      connecting={liveStatus === "connecting"} onAction={(action) => onAction(computer.key, action)} />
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
