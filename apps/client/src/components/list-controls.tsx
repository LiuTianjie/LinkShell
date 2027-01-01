import { Pressable, ScrollView, View, type ColorValue } from "react-native";
import { haptics } from "@/lib/haptics";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Text } from "./fixed-text";
import { Icon, type IconProps } from "./icon";
import { LinkDot } from "./status";

// The controls under a tab's title: which computers it lists, how the list is ordered, and the
// filters. The Sessions and Projects tabs draw the same three, so they live here once.

/** The row height the scope and sort controls share; their touch area is padded out to 44 by `CONTROL_SLOP`. */
const CONTROL_HEIGHT = 36;
export const CONTROL_SLOP = { top: 4, bottom: 4, left: 6, right: 6 } as const;

/** Which computers the list covers: a connection dot, the name, an optional count and the menu chevrons. */
export function ScopeControl({
  label,
  health,
  detail,
  detailColor = colors.secondaryLabel,
  menu = true,
  pressed = false,
}: {
  label: string;
  /** The connection the name stands for; omit for a label with no live state. */
  health?: "online" | "connecting" | "error" | "offline";
  /** A short figure after the name: "1/2" computers online, a battery percentage. */
  detail?: string;
  detailColor?: ColorValue;
  /** False where the name is a caption and nothing opens. */
  menu?: boolean;
  pressed?: boolean;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: CONTROL_HEIGHT, maxWidth: "100%", opacity: pressed ? 0.6 : 1 }}>
      {health ? <LinkDot health={health} /> : null}
      <Text numberOfLines={1} style={[type.subhead, { flexShrink: 1, fontWeight: "500", color: menu ? colors.label : colors.secondaryLabel }]}>
        {label}
      </Text>
      {detail ? (
        <Text numberOfLines={1} style={[type.footnote, { flexShrink: 0, color: detailColor, fontVariant: ["tabular-nums"] }]}>
          {detail}
        </Text>
      ) : null}
      {menu ? <Icon sf="chevron.up.chevron.down" md="unfold_more" size={11} weight="semibold" color={colors.quaternaryLabel} /> : null}
    </View>
  );
}

/** How the list is ordered or grouped: the current choice, opening a menu of the others. */
export function SortControl({ icon, label, pressed = false }: { icon: Pick<IconProps, "sf" | "md">; label: string; pressed?: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: CONTROL_HEIGHT, opacity: pressed ? 0.6 : 1 }}>
      <Icon {...icon} size={13} color={colors.secondaryLabel} />
      <Text numberOfLines={1} style={[type.footnote, { fontWeight: "500", color: colors.secondaryLabel }]}>
        {label}
      </Text>
      <Icon sf="chevron.up.chevron.down" md="unfold_more" size={10} weight="semibold" color={colors.quaternaryLabel} />
    </View>
  );
}

export interface FilterChip<K extends string = string> {
  key: K;
  label: string;
  count?: number;
}

/**
 * One row of filters. Every chip has a capsule, so the first one starts on the page margin
 * whether or not it is selected; the selected one takes the accent, as a selected row does.
 * `bleed` is the page margin: the row scrolls out to the screen edge and rests on the margin.
 */
export function FilterChips<K extends string>({
  chips,
  selected,
  onSelect,
  bleed = 0,
}: {
  chips: readonly FilterChip<K>[];
  selected: K;
  onSelect: (key: K) => void;
  bleed?: number;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={{ marginHorizontal: -bleed, flexGrow: 0 }}
      contentContainerStyle={{ gap: 8, paddingHorizontal: bleed }}
    >
      {chips.map((chip) => {
        const active = selected === chip.key;
        const tone = active ? colors.accent : colors.secondaryLabel;
        return (
          <Pressable
            key={chip.key}
            onPress={() => {
              if (active) return;
              haptics.selection();
              onSelect(chip.key);
            }}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={chip.count !== undefined ? `${chip.label} ${chip.count}` : chip.label}
            hitSlop={{ top: 6, bottom: 6 }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              height: 32,
              paddingHorizontal: 12,
              borderRadius: 16,
              borderCurve: "continuous",
              backgroundColor: active ? colors.accentSoft : colors.fill,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Text style={[type.footnote, { color: tone, fontWeight: active ? "600" : "500" }]}>{chip.label}</Text>
            {chip.count !== undefined ? (
              <Text style={[type.caption, { color: tone, opacity: active ? 0.85 : 0.8, fontWeight: "500", fontVariant: ["tabular-nums"] }]}>
                {chip.count}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
