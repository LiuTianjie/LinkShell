import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon, type IconProps } from "@/components/icon";
import { haptics } from "@/lib/haptics";
import { colors } from "@/theme/colors";
import { usePadRail } from "./pad-rail-tabs";

// The sidebar, the conversation and the tools pane each start with one bar. They share a height,
// a bottom hairline and one kind of button, so the three lines meet and the controls sit on one row.

/** Beside the rail the bars are as tall as the rail is wide: their controls centre on the rail's first tab and on the other tabs' titles. */
const RAIL_HEADER_HEIGHT = 56;
const HEADER_HEIGHT = 48;

export function usePadHeaderHeight(): number {
  return usePadRail() ? RAIL_HEADER_HEIGHT : HEADER_HEIGHT;
}

/** A 32 pt button 8 pt from the pane's edge puts its 16 pt glyph on the pane's 16 pt text margin. */
export const PAD_HEADER_INSET = 8;
/** The sidebar list's own margin (`HomeList`), which the sidebar header is drawn inside. */
export const PAD_SIDEBAR_INSET = 8;
export const PAD_CONTROL_SIZE = 32;
const CONTROL_SLOP = (44 - PAD_CONTROL_SIZE) / 2;

export const padHeader = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: PAD_HEADER_INSET,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.fill,
  },
  group: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  /** The shape of a control that a menu opens from, where the system owns the press. */
  control: {
    width: PAD_CONTROL_SIZE,
    height: PAD_CONTROL_SIZE,
    borderRadius: PAD_CONTROL_SIZE / 2,
    alignItems: "center",
    justifyContent: "center",
  },
});

/** The one header button: clear at rest, `fill` while held or while what it opens is showing. */
export function PadHeaderButton({
  icon,
  label,
  onPress,
  active = false,
  expanded,
  disabled = false,
  size = 16,
  haptic = true,
  children,
}: {
  icon: Pick<IconProps, "sf" | "md">;
  label: string;
  onPress: () => void;
  active?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  size?: number;
  /** Off where the caller's handler already gives the tap its feedback. */
  haptic?: boolean;
  children?: ReactNode;
}) {
  return (
    <Pressable
      onPress={() => {
        if (haptic) haptics.selection();
        onPress();
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, ...(expanded === undefined ? {} : { expanded }) }}
      hitSlop={CONTROL_SLOP}
      style={({ pressed }) => [
        padHeader.control,
        { backgroundColor: active || pressed ? colors.fill : "transparent", opacity: disabled ? 0.35 : 1 },
      ]}
    >
      <Icon {...icon} size={size} color={active ? colors.label : colors.secondaryLabel} />
      {children}
    </Pressable>
  );
}

/** A header glyph inside a menu trigger, drawn as the buttons beside it. */
export function PadHeaderGlyph({ icon, label, size = 16 }: { icon: Pick<IconProps, "sf" | "md">; label: string; size?: number }) {
  return (
    <View accessible accessibilityRole="button" accessibilityLabel={label} hitSlop={CONTROL_SLOP} style={padHeader.control}>
      <Icon {...icon} size={size} color={colors.secondaryLabel} />
    </View>
  );
}
