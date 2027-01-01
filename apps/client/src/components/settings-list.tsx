import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type ColorValue } from "react-native";
import { colors } from "@/theme/colors";
import { groupTitle, listLayout, type } from "@/theme/type";
import { AppMenu } from "./app-menu";
import { Text } from "./fixed-text";
import { Icon, type IconProps } from "./icon";

type SymbolPair = Pick<IconProps, "sf" | "md">;

export function SettingsSection({ title, footer, children }: { title?: string; footer?: string; children: ReactNode }) {
  return (
    <View>
      {title ? <Text accessibilityRole="header" style={[groupTitle, { color: colors.label, marginBottom: 4 }]}>{title}</Text> : null}
      {children}
      {footer ? <Text style={[type.footnote, { color: colors.secondaryLabel, marginTop: 6 }]}>{footer}</Text> : null}
    </View>
  );
}

export function SettingsDivider({ inset = 0 }: { inset?: number }) {
  return <View style={{ height: StyleSheet.hairlineWidth, marginLeft: inset, backgroundColor: colors.fill }} />;
}

interface LineProps {
  icon?: SymbolPair;
  title: string;
  value?: string;
  detail?: string;
  accessory?: ReactNode;
  tint?: ColorValue;
}

function Line({ icon, title, value, detail, accessory, tint }: LineProps) {
  return (
    <View style={styles.line}>
      {/* With a detail line the glyph sits on the title's line, not between the two. */}
      {icon && <View style={[styles.icon, detail ? styles.iconFirstLine : null]}><Icon {...icon} size={19} color={tint ?? colors.secondaryLabel} /></View>}
      <View style={styles.copy}>
        <Text style={[type.callout, { color: tint ?? colors.label }]}>{title}</Text>
        {detail ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{detail}</Text> : null}
      </View>
      {value ? <Text numberOfLines={2} ellipsizeMode="middle" style={[type.subhead, styles.value, { color: colors.secondaryLabel }]}>{value}</Text> : null}
      {accessory}
    </View>
  );
}

export function SettingsRow({ onPress, expanded, ...props }: LineProps & { onPress?: () => void; expanded?: boolean }) {
  if (!onPress) return <Line {...props} />;
  const arrow = expanded === undefined
    ? <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.quaternaryLabel} weight="semibold" />
    : <Icon sf={expanded ? "chevron.up" : "chevron.down"} md={expanded ? "expand_less" : "expand_more"} size={13} color={colors.quaternaryLabel} weight="semibold" />;
  return (
    <Pressable accessibilityRole="button" accessibilityState={expanded === undefined ? undefined : { expanded }} onPress={onPress}
      style={({ pressed }) => ({ backgroundColor: pressed ? colors.fill : "transparent" })}>
      <Line {...props} accessory={props.accessory ?? arrow} />
    </Pressable>
  );
}

export function SettingsMenu<T extends string>({ title, icon, options, selected, onChange }: {
  title: string;
  icon?: SymbolPair;
  options: readonly { value: T; label: string }[];
  selected: T;
  onChange: (value: T) => void;
}) {
  const value = options.find((option) => option.value === selected)?.label;
  return (
    <AppMenu title={title} actions={options.map((option) => ({
      id: option.value, title: option.label, state: option.value === selected ? "on" : "off",
    }))} onPressAction={({ nativeEvent }) => {
      const option = options.find((item) => item.value === nativeEvent.event);
      if (option) onChange(option.value);
    }}>
      <View accessible accessibilityRole="button" accessibilityLabel={title} accessibilityValue={{ text: value }}>
        <Line title={title} icon={icon} value={value} accessory={<Icon sf="chevron.up.chevron.down" md="unfold_more" size={12} color={colors.quaternaryLabel} weight="semibold" />} />
      </View>
    </AppMenu>
  );
}

const styles = StyleSheet.create({
  line: { minHeight: 52, paddingVertical: 10, gap: listLayout.gap, flexDirection: "row", alignItems: "center" },
  icon: { width: listLayout.icon, alignItems: "center" },
  iconFirstLine: { alignSelf: "flex-start", height: type.callout.lineHeight, justifyContent: "center" },
  copy: { flex: 1, minWidth: 0, gap: 3 },
  value: { maxWidth: "48%", textAlign: "right", fontVariant: ["tabular-nums"] },
});
