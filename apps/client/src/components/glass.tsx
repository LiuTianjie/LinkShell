import { BlurView } from "expo-blur";
import { GlassView, isGlassEffectAPIAvailable, isLiquidGlassAvailable, type GlassViewProps } from "expo-glass-effect";
import { useSyncExternalStore } from "react";
import { AccessibilityInfo, Platform, StyleSheet, useColorScheme, View, type StyleProp, type ViewStyle } from "react-native";
import { colors, palette } from "@/theme/colors";

const liquidGlass = isLiquidGlassAvailable() && isGlassEffectAPIAvailable();

let reduce = false;
const listeners = new Set<() => void>();
let subscription: ReturnType<typeof AccessibilityInfo.addEventListener> | undefined;
function subscribeTransparency(notify: () => void) {
  listeners.add(notify);
  if (!subscription && Platform.OS === "ios") {
    let changed = false;
    const update = (next: boolean) => {
      changed = true;
      if (next === reduce) return;
      reduce = next;
      for (const listener of listeners) listener();
    };
    const current = AccessibilityInfo.addEventListener("reduceTransparencyChanged", update);
    subscription = current;
    void AccessibilityInfo.isReduceTransparencyEnabled().then((value) => {
      if (current === subscription && !changed) update(value);
    }).catch(() => {});
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      subscription?.remove();
      subscription = undefined;
    }
  };
}
const readTransparency = () => reduce;
export function useReduceTransparency(): boolean {
  return useSyncExternalStore(subscribeTransparency, readTransparency, readTransparency);
}

/**
 * Floating chrome: liquid glass on iOS 26, a material blur before that, and a
 * solid surface when the user asked for less transparency. Never clip it or
 * fade it; it clips itself to its own borderRadius.
 */
export function Glass({
  style,
  interactive = false,
  tint,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  interactive?: boolean;
  tint?: GlassViewProps["tintColor"];
  children?: React.ReactNode;
}) {
  const reduceTransparency = useReduceTransparency();
  const dark = useColorScheme() === "dark";
  if (Platform.OS === "android") {
    // Android can only blur a declared target view; floating chrome over live
    // content gets a frosted solid surface instead, like Material 3's elevated sheets.
    return (
      <View
        style={[
          {
            backgroundColor: tint ?? (dark ? palette.dark : palette.light).chrome,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: (dark ? palette.dark : palette.light).chromeBorder,
            boxShadow: dark ? "0 6px 24px rgba(0,0,0,0.5)" : "0 6px 24px rgba(20,24,60,0.12)",
          },
          style,
        ]}
      >
        {children}
      </View>
    );
  }
  if (reduceTransparency) {
    return <View style={[{ backgroundColor: tint ?? colors.cardRaised, borderCurve: "continuous" }, style]}>{children}</View>;
  }
  if (liquidGlass) {
    return (
      <GlassView style={[{ borderCurve: "continuous" }, style]} isInteractive={interactive} tintColor={tint}>
        {children}
      </GlassView>
    );
  }
  return (
    <BlurView
      tint="systemChromeMaterial"
      intensity={90}
      style={[{ overflow: "hidden", borderCurve: "continuous", backgroundColor: tint }, style]}
    >
      {children}
    </BlurView>
  );
}
