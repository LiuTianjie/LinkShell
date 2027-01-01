import { router } from "expo-router";
import { Pressable } from "react-native";
import { useClient, useConnection, useConnectionSettling, useConnectionStatus } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Text } from "./fixed-text";
import { Icon } from "./icon";
import { CONTROL_SLOP, ScopeControl } from "./list-controls";
import { LinkDot } from "./status";

/**
 * Which computers the Sessions and Projects tabs list: the selected computer or all of them,
 * with its connection at a glance. Opens the computer picker. `small` is the iPad sidebar's
 * compact form.
 */
export function ScopeSwitcher({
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
  const detail = allScope
    ? `${onlineCount}/${totalCount}`
    : typeof batteryPercent === "number"
      ? `${Math.round(batteryPercent)}%`
      : undefined;
  const detailColor = !allScope && lowBattery ? colors.danger : colors.secondaryLabel;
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
      hitSlop={CONTROL_SLOP}
      style={small ? ({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        maxWidth: "100%",
        gap: 6,
        // The sidebar header's controls are 32 pt: the switcher is one of them.
        minHeight: 32,
        paddingHorizontal: 8,
        borderRadius: radius.control,
        borderCurve: "continuous",
        backgroundColor: pressed ? colors.fill : "transparent",
      }) : { alignSelf: "flex-start", maxWidth: "100%" }}
    >
      {({ pressed }) => small ? (
        <>
          <LinkDot health={health} />
          <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "600", flexShrink: 1 }]}>
            {label}
          </Text>
          {detail ? (
            <Text numberOfLines={1} style={[type.caption, { flexShrink: 0, color: detailColor, fontVariant: ["tabular-nums"] }]}>
              {detail}
            </Text>
          ) : null}
          <Icon sf="chevron.up.chevron.down" md="unfold_more" size={10} weight="semibold" color={colors.quaternaryLabel} />
        </>
      ) : (
        <ScopeControl label={label} health={health} detail={detail} detailColor={detailColor} pressed={pressed} />
      )}
    </Pressable>
  );
}
