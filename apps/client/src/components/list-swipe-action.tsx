import { Pressable, View, type ColorValue } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon, type IconProps } from "@/components/icon";
import { type } from "@/theme/type";

/**
 * A swiped row runs to the screen's edges: the swipeable steps out of the list's page margin by
 * `bleed` and the row's content steps back in, so the row rests where it was, its content is
 * clipped at the screen edge rather than at the margin, and the actions sit flush against the edge.
 */
export function swipeBleed(bleed: number) {
  return {
    containerStyle: { marginHorizontal: -bleed },
    childrenContainerStyle: { paddingHorizontal: bleed },
  } as const;
}

// Swipe actions fill a rectangular strip of the row, independent of group position.
export const SWIPE_ACTION_WIDTH = 84;

export function ListSwipeAction({
  sf, md, label, accessibilityLabel = label, onPress, backgroundColor, color, compact = false,
}: Pick<IconProps, "sf" | "md"> & {
  label: string;
  accessibilityLabel?: string;
  onPress: () => void;
  backgroundColor: ColorValue;
  color: ColorValue;
  compact?: boolean;
}) {
  return (
    <View style={{ width: SWIPE_ACTION_WIDTH, backgroundColor }}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        style={({ pressed }) => ({
          flex: 1, alignItems: "center", justifyContent: "center", gap: compact ? 1 : 4,
          paddingHorizontal: 4, opacity: pressed ? 0.6 : 1,
        })}
      >
        <Icon sf={sf} md={md} size={compact ? 15 : 17} color={color} />
        <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[type.caption, { color, fontWeight: "600" }]}>
          {label}
        </Text>
      </Pressable>
    </View>
  );
}
