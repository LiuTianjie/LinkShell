import { useState } from "react";
import { Pressable, StyleSheet, View, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { fadeEntering, fadeExiting, MOTION_FAST } from "@/lib/motion";
import { colors } from "@/theme/colors";

const CORNERS = [
  "borderRadius",
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomLeftRadius",
  "borderBottomRightRadius",
  "borderCurve",
] as const;

/**
 * A held row's `fill` wash. It sits over the row's own background instead of
 * replacing it: in dark mode `fill` over the black page is the card's own
 * colour, so a replaced background would show no feedback at all. Put it
 * first inside the view that draws the background, with that view's corners.
 */
export function PressedWash({ pressed, style }: { pressed: boolean; style?: StyleProp<ViewStyle> }) {
  const reduced = useReducedMotion();
  if (!pressed) return null;
  return (
    <Animated.View
      entering={fadeEntering(reduced, 80)}
      exiting={fadeExiting(reduced, MOTION_FAST)}
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, style, { backgroundColor: colors.fill }]}
    />
  );
}

/**
 * The app's press feedback for custom rows and buttons, which never scales: a
 * row gets the `fill` wash behind its content, a button drops to 60%. Pass
 * children as a function to draw the wash yourself (`PressedWash`) when the
 * background is on a child rather than on `style`.
 */
export function PressableFeedback({
  style,
  outerStyle,
  feedback = "row",
  children,
  ...props
}: Omit<PressableProps, "style" | "children"> & {
  style?: StyleProp<ViewStyle>;
  /** Layout of the pressable itself in its parent (`flex: 1` to share a row); `style` is the visible row or button inside it. */
  outerStyle?: StyleProp<ViewStyle>;
  feedback?: "row" | "button";
  children: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode);
}) {
  const [pressed, setPressed] = useState(false);
  const custom = typeof children === "function";
  const flat = !custom && style ? StyleSheet.flatten(style) : undefined;
  let corners: ViewStyle | undefined;
  if (!custom && feedback !== "button" && flat) {
    for (const key of CORNERS) {
      if (flat[key] !== undefined) {
        corners ??= {};
        (corners as Record<string, unknown>)[key] = flat[key];
      }
    }
  }
  return (
    <Pressable
      {...props}
      onPressIn={(event) => {
        setPressed(true);
        props.onPressIn?.(event);
      }}
      onPressOut={(event) => {
        setPressed(false);
        props.onPressOut?.(event);
      }}
      pressRetentionOffset={16}
      style={outerStyle}
    >
      {feedback === "button" && !custom ? (
        <View
          style={[
            style,
            {
              opacity: (typeof flat?.opacity === "number" ? flat.opacity : 1) * (pressed ? 0.6 : 1),
            },
          ]}
        >
          {children}
        </View>
      ) : (
        <View style={style}>
          {custom ? null : <PressedWash pressed={pressed} style={corners} />}
          {custom ? children({ pressed }) : children}
        </View>
      )}
    </Pressable>
  );
}
