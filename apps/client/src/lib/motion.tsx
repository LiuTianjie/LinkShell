import { useEffect, type ReactNode } from "react";
import type { ColorValue, StyleProp, ViewStyle } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeInDown,
  FadeInUp,
  FadeOut,
  FadeOutDown,
  FadeOutUp,
  LinearTransition,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { Icon } from "@/components/icon";
import { colors } from "@/theme/colors";

/**
 * Shared mobile motion tokens aligned with docs/design/visual-system.md:
 * cubic-bezier(0.22, 1, 0.36, 1) and all interaction/layout transitions <= 200ms.
 */
export const MOTION_FAST = 110;
export const MOTION_BASE = 160;
export const MOTION_SLOW = 200;

let cachedEaseOut: ReturnType<typeof Easing.bezier> | undefined;
export function motionEaseOut() {
  if (!cachedEaseOut && typeof Easing?.bezier === "function") {
    cachedEaseOut = Easing.bezier(0.22, 1, 0.36, 1);
  }
  return cachedEaseOut;
}

export function fadeEntering(reduced: boolean, duration = MOTION_BASE) {
  if (reduced || !FadeIn) return undefined;
  const ease = motionEaseOut();
  const anim = FadeIn.duration(duration);
  return ease ? anim.easing(ease) : anim;
}

export function fadeExiting(reduced: boolean, duration = MOTION_FAST) {
  if (reduced || !FadeOut) return undefined;
  const ease = motionEaseOut();
  const anim = FadeOut.duration(duration);
  return ease ? anim.easing(ease) : anim;
}

export function slideUpEntering(reduced: boolean, duration = MOTION_BASE) {
  if (reduced || !FadeInDown) return undefined;
  const ease = motionEaseOut();
  const anim = FadeInDown.duration(duration);
  return ease ? anim.easing(ease) : anim;
}

export function slideDownExiting(reduced: boolean, duration = MOTION_FAST) {
  if (reduced || !FadeOutDown) return undefined;
  const ease = motionEaseOut();
  const anim = FadeOutDown.duration(duration);
  return ease ? anim.easing(ease) : anim;
}

export function disclosureEntering(reduced: boolean, duration = MOTION_BASE) {
  if (reduced || !FadeInUp) return undefined;
  const ease = motionEaseOut();
  const anim = FadeInUp.duration(duration);
  return ease ? anim.easing(ease) : anim;
}

export function disclosureExiting(reduced: boolean, duration = MOTION_FAST) {
  if (reduced || !FadeOutUp) return undefined;
  const ease = motionEaseOut();
  const anim = FadeOutUp.duration(duration);
  return ease ? anim.easing(ease) : anim;
}

export function smoothLayout(reduced: boolean, duration = MOTION_BASE) {
  if (reduced || !LinearTransition) return undefined;
  const ease = motionEaseOut();
  const anim = LinearTransition.duration(duration);
  return ease ? anim.easing(ease) : anim;
}

/**
 * Smoothly rotates a disclosure chevron on the UI thread while honoring system Reduce Motion.
 */
export function AnimatedChevron({
  open,
  direction = "down",
  size = 12,
  color = colors.tertiaryLabel,
}: {
  open: boolean;
  /** "down": chevron.down rotates 0 -> 180deg; "right": chevron.right rotates 0 -> 90deg. */
  direction?: "down" | "right";
  size?: number;
  color?: ColorValue;
}) {
  const reduced = useReducedMotion();
  const target = open ? (direction === "right" ? 90 : 180) : 0;
  const deg = useSharedValue(target);

  useEffect(() => {
    const ease = motionEaseOut();
    deg.value = reduced ? target : withTiming(target, ease ? { duration: MOTION_BASE, easing: ease } : { duration: MOTION_BASE });
  }, [deg, reduced, target]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${deg.value}deg` }],
  }));

  return (
    <Animated.View style={animatedStyle}>
      <Icon
        sf={direction === "right" ? "chevron.right" : "chevron.down"}
        md={direction === "right" ? "chevron_right" : "expand_more"}
        size={size}
        color={color}
        weight="semibold"
      />
    </Animated.View>
  );
}

/**
 * Smooth reveal wrapper for collapsible sections, drawers, and panels.
 * Strictly opacity/translate transitions <= 200ms and instant under Reduce Motion.
 */
export function SmoothDisclosure({
  open,
  children,
  style,
}: {
  open: boolean;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  if (!open) return null;
  return (
    <Animated.View
      entering={fadeEntering(reduced, MOTION_BASE)}
      exiting={fadeExiting(reduced, MOTION_FAST)}
      style={style}
    >
      {children}
    </Animated.View>
  );
}
