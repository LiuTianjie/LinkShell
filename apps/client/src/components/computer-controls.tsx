import { type IconProps } from "./icon";
import { useClient, useConnection } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { computerDescription, computerProfile } from "@/lib/computer-profile";
import { useComputers } from "@/lib/computers";
import { useLocale } from "@/lib/locale";
import { haptics } from "@/lib/haptics";
import { SettingsRow } from "./settings-list";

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
  // "MacBook Pro (14-inch, Nov 2023)" joined to the system name wraps mid-phrase on a narrow
  // screen. The family stays on the line every list shows; size and generation get their own.
  const family = profile.hardwareModel?.family;
  const product = profile.hardwareModel?.productName;
  const modelDetail = !product || product === family
    ? undefined
    : family && product.startsWith(`${family} (`) && product.endsWith(")")
      ? product.slice(family.length + 2, -1)
      : product;
  return {
    computer,
    machine,
    profile,
    name: computerDisplayName(computer, names),
    description: computerDescription(profile, locale),
    modelDetail,
    transport,
  };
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
