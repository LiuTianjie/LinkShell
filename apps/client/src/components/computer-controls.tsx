import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { Text } from "./fixed-text";
import { Icon, type IconProps } from "./icon";
import { useClient, useConnection } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { computerDescription, computerProfile } from "@/lib/computer-profile";
import { useComputers } from "@/lib/computers";
import { useLocale } from "@/lib/locale";
import { haptics } from "@/lib/haptics";
import { colors } from "@/theme/colors";
import { SettingsRow } from "./settings-list";
import { type } from "@/theme/type";

export function useComputerPresentation() {
  const { computer } = useConnection();
  const machine = useClient((s) => s.machine);
  const cache = useComputers((s) => s.saved.profiles?.[computer.key]);
  const names = useComputerNames((s) => s.names);
  const { t, pick, locale } = useLocale();
  const profile = computerProfile(computer, cache, machine);
  const hybrid = computer.kind === "relay" ? Boolean(computer.lanUrl) : Boolean(computer.fallbackGateway);
  const transport = hybrid
    ? pick({ zh: "局域网优先 · 中继备用", en: "LAN first · Relay fallback", ja: "LAN 優先・リレー併用" })
    : computer.kind === "relay"
      ? t("connection.gatewayRelay")
      : t("connection.lanDirect");
  return {
    computer,
    machine,
    profile,
    name: computerDisplayName(computer, names),
    description: computerDescription(profile, locale, true),
    transport,
  };
}

export function ComputerSheetHeading({ title }: { title: string }) {
  const { t } = useLocale();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 14 }}>
      <Text accessibilityRole="header" style={[type.title, { flex: 1, color: colors.label }]}>
        {title}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("common.close")}
        onPress={() => router.back()}
        style={({ pressed }) => ({
          width: 44,
          height: 44,
          alignItems: "center",
          justifyContent: "center",
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <View
          style={{
            width: 32,
            height: 32,
            borderRadius: 16,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.fill,
          }}
        >
          <Icon sf="xmark" md="close" size={16} color={colors.label} />
        </View>
      </Pressable>
    </View>
  );
}

export function ComputerAction({
  label,
  detail,
  icon,
  expanded,
  onPress,
}: {
  label: string;
  detail?: string;
  icon?: Pick<IconProps, "sf" | "md">;
  expanded?: boolean;
  onPress: () => void;
}) {
  return <SettingsRow title={label} value={detail} expanded={expanded} icon={icon}
    onPress={() => { haptics.selection(); onPress(); }} />;
}
