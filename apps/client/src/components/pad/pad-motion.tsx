import { forwardRef, useEffect, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";

/**
 * Unified motion tokens for iPad UI chrome. All animations stay strictly on
 * GPU-composited `transform` and `opacity` (never Yoga layout props like
 * `left`/`width`/`height` on containers) and never use Reanimated CSS
 * `transitionProperty`, avoiding both Fabric ShadowTree commit contention and
 * Reanimated 4.5.1 CSS-transition scheduling races.
 */
export const PAD_EASE_OUT = Easing.bezier(0.2, 0, 0, 1);

export const PAD_SPRING_SNAPPY = {
  damping: 24,
  stiffness: 340,
  mass: 0.85,
  reduceMotion: ReduceMotion.System,
} as const;

export const PAD_SPRING_GENTLE = {
  damping: 28,
  stiffness: 260,
  mass: 1,
  reduceMotion: ReduceMotion.System,
} as const;

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/**
 * UI-thread press feedback for sparse iPad chrome (rail tabs, header buttons,
 * filter chips, tool tabs): the button fades to `pressedOpacity` (60% by
 * default, as every button in the app does) and never scales. Kept off dense
 * list rows so hundreds of timeline items never allocate per-row worklet nodes.
 */
export const PadSpringPressable = forwardRef<
  View,
  Omit<PressableProps, "style" | "children"> & {
    pressedOpacity?: number;
    style?: StyleProp<ViewStyle>;
    children: ReactNode;
  }
>(function PadSpringPressable(
  { pressedOpacity = 0.6, style, onPressIn, onPressOut, children, ...props },
  ref,
) {
  const reduced = useReducedMotion();
  const press = useSharedValue(0);
  const flatStyle = StyleSheet.flatten(style);
  const baseOpacity = typeof flatStyle?.opacity === "number" ? flatStyle.opacity : 1;

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: baseOpacity * (1 - press.value * (1 - pressedOpacity)),
  }), [baseOpacity, pressedOpacity]);

  return (
    <AnimatedPressable
      {...props}
      ref={ref}
      onPressIn={(event) => {
        press.value = reduced ? 1 : withTiming(1, { duration: 90, easing: PAD_EASE_OUT });
        onPressIn?.(event);
      }}
      onPressOut={(event) => {
        press.value = reduced ? 0 : withTiming(0, { duration: 160, easing: PAD_EASE_OUT });
        onPressOut?.(event);
      }}
      style={[style, animatedStyle]}
    >
      {children}
    </AnimatedPressable>
  );
});

/**
 * Compositor-only translate entrance nudge for mounted iPad panes.
 * Strictly translate-only (`scale` is never animated so heavy viewports avoid
 * offscreen Metal re-rasterization) and preserves tree depth when `enabled` toggles.
 */
export function PadPaneGlide({
  triggerKey,
  enabled = true,
  active = true,
  offsetX = 0,
  offsetY = 0,
  startScale: _startScale,
  style,
  children,
}: {
  triggerKey: string | number;
  enabled?: boolean;
  active?: boolean;
  offsetX?: number;
  offsetY?: number;
  /** @deprecated Ignored to avoid offscreen Metal re-rasterization on heavy viewports. */
  startScale?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const x = useSharedValue(0);
  const y = useSharedValue(0);

  useEffect(() => {
    if (!enabled || !active || reduced) {
      x.value = 0;
      y.value = 0;
      return;
    }
    x.value = offsetX;
    y.value = offsetY;
    x.value = withSpring(0, PAD_SPRING_GENTLE);
    y.value = withSpring(0, PAD_SPRING_GENTLE);
  }, [enabled, active, triggerKey, offsetX, offsetY, reduced, x, y]);

  const animatedStyle = useAnimatedStyle(() => ({
    flex: 1,
    transform: [
      { translateX: x.value },
      { translateY: y.value },
    ],
  }));

  return <Animated.View style={[style, animatedStyle]}>{children}</Animated.View>;
}

/**
 * Wraps a selectable icon (active rail icon, active tool button). It used to
 * pop on selection; the visual system allows no scaling, so selection shows
 * only in what the caller draws (tint, weight, fill). Kept so callers keep
 * their tree depth.
 */
export function PadActiveBounce({
  style,
  children,
}: {
  active: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return <View style={style}>{children}</View>;
}
