import { Pressable, View, type ColorValue } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon, type IconProps } from "@/components/icon";
import { listLayout, type } from "@/theme/type";

// Extend the opaque foreground past the text while dragging, without moving
// the resting row or reducing its available width. Inset rows already have a gap.
export const swipeContentGutter = {
  marginHorizontal: -listLayout.gap,
  paddingHorizontal: listLayout.gap,
};

// Swipe actions fill a rectangular strip of the row, independent of group position.
export function ListSwipeAction({
  sf, md, label, accessibilityLabel = label, onPress, backgroundColor, color, compact = false, gutter,
}: Pick<IconProps, "sf" | "md"> & {
  label: string;
  accessibilityLabel?: string;
  onPress: () => void;
  backgroundColor: ColorValue;
  color: ColorValue;
  compact?: boolean;
  gutter?: "left" | "right";
}) {
  return (
    <View style={{
      width: 84 - (gutter ? listLayout.gap : 0),
      marginLeft: gutter === "left" ? listLayout.gap : 0,
      marginRight: gutter === "right" ? listLayout.gap : 0,
      backgroundColor,
    }}>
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
