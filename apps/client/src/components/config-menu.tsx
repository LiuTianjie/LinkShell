import { configOptionMenuItems, resolveConfigMenuSelection } from "@linkshell/client-core";
import { AppMenu } from "@/components/app-menu";
import type { SessionConfigOption } from "@linkshell/wire";
import { View } from "react-native";
import { Text } from "@/components/fixed-text";
import { configMenuActions } from "@/lib/config-menu-actions";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { isRisky, modelChipLabel, optionLabel, valueLabel } from "@/lib/labels";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Icon } from "./icon";

/** The value of one session setting, at the end of its row; a tap opens the platform's menu of choices. */
export function ConfigMenu({
  option,
  onChange,
  disabled = false,
}: {
  option: SessionConfigOption;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const { pick, locale } = useLocale();
  const risky = option.category === "mode" && isRisky(option.current);
  const timing = option.id === "permissions"
    ? pick({ zh: "切换后在当前会话继续", en: "Applies to this session right away", ja: "切り替え後もこのセッションで続行" })
    : option.category === "model" || option.category === "effort"
      ? pick({ zh: "从下一条消息开始生效", en: "Applies from the next message", ja: "次のメッセージから適用" })
      : undefined;

  const actions = configMenuActions(configOptionMenuItems(option, locale), { disabled });

  return (
    <AppMenu
      title={timing ? `${optionLabel(option, locale)} · ${timing}` : optionLabel(option, locale)}
      actions={actions}
      shouldOpenOnLongPress={false}
      onOpenMenu={() => haptics.selection()}
      onPressAction={({ nativeEvent }) => {
        const selection = resolveConfigMenuSelection([option], nativeEvent.event);
        if (selection) onChange(selection.value);
      }}
    >
      {/* One shape for every setting: the value on the right, a shield before a permission mode (orange when the agent can do anything). */}
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={pick({ zh: `${optionLabel(option, locale)}：${valueLabel(option, option.current, locale)}`, en: `${optionLabel(option, locale)}: ${valueLabel(option, option.current, locale)}`, ja: `${optionLabel(option, locale)}：${valueLabel(option, option.current, locale)}` })}
        style={{ minHeight: 44, paddingVertical: 7, paddingLeft: 6, flexDirection: "row", alignItems: "center", gap: 5, opacity: disabled ? 0.5 : 1 }}
      >
        {option.category === "mode" ? (
          <Icon sf={risky ? "exclamationmark.shield.fill" : "lock.shield"} md={risky ? "gpp_maybe" : "shield"} size={14} color={risky ? colors.waiting : colors.secondaryLabel} />
        ) : null}
        <Text numberOfLines={1} style={[type.subhead, { color: risky ? colors.waiting : colors.secondaryLabel, maxWidth: 170 }]}>
          {option.category === "model" ? modelChipLabel(option, locale) : valueLabel(option, option.current, locale)}
        </Text>
        <Icon sf="chevron.up.chevron.down" md="unfold_more" size={12} color={colors.quaternaryLabel} weight="semibold" />
      </View>
    </AppMenu>
  );
}
