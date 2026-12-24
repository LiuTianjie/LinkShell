import { Platform, Pressable, StyleSheet, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useStore } from "zustand";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { slideDownExiting, slideUpEntering, smoothLayout } from "@/lib/motion";
import { dismissToast, toastStore, type ToastItem, type ToastTone } from "@/lib/toast";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

function toneDotColor(tone: ToastTone) {
  switch (tone) {
    case "ok":
      return colors.ok;
    case "waiting":
      return colors.waiting;
    case "danger":
      return colors.danger;
    default:
      return null;
  }
}

function ToastCard({ item }: { item: ToastItem }) {
  const reduced = useReducedMotion();
  const { t } = useLocale();
  const dotColor = toneDotColor(item.tone);

  return (
    <Animated.View
      entering={slideUpEntering(reduced)}
      exiting={slideDownExiting(reduced)}
      layout={smoothLayout(reduced)}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={{
        width: "100%",
        maxWidth: 460,
        backgroundColor: colors.cardRaised,
        borderRadius: radius.card,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
        paddingLeft: 14,
        paddingRight: item.action ? 8 : 10,
        paddingVertical: 10,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        ...(Platform.OS === "ios"
          ? {
              shadowColor: "#000000",
              shadowOpacity: 0.14,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 4 },
            }
          : { elevation: 4 }),
      }}
    >
      {dotColor ? (
        <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: dotColor, flexShrink: 0 }} />
      ) : null}
      <Text numberOfLines={2} style={[type.footnote, { flex: 1, color: colors.label, fontWeight: "500" }]}>
        {item.message}
      </Text>
      {item.action ? (
        <Pressable
          onPress={() => {
            haptics.selection();
            const action = item.action;
            dismissToast(item.id);
            void action?.onAction();
          }}
          accessibilityRole="button"
          accessibilityLabel={item.action.label}
          hitSlop={6}
          style={({ pressed }) => ({
            minHeight: 32,
            paddingHorizontal: 11,
            borderRadius: 16,
            borderCurve: "continuous",
            backgroundColor: colors.accentSoft,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>
            {item.action.label}
          </Text>
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => dismissToast(item.id)}
        accessibilityRole="button"
        accessibilityLabel={t("common.close")}
        hitSlop={8}
        style={({ pressed }) => ({
          width: 28,
          height: 28,
          borderRadius: 14,
          alignItems: "center",
          justifyContent: "center",
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Icon sf="xmark" md="close" size={12} color={colors.tertiaryLabel} weight="semibold" />
      </Pressable>
    </Animated.View>
  );
}

/**
 * Root-level floating toast stack. Kept strictly pointerEvents="box-none" and
 * zero scrim blur per docs/design/visual-system.md.
 */
export function ToastHost() {
  const toasts = useStore(toastStore, (state) => state.toasts);
  const insets = useSafeAreaInsets();
  if (toasts.length === 0) return null;

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: Math.max(14, insets.left + 14),
        right: Math.max(14, insets.right + 14),
        // Clear both home indicator and floating bottom tab bar comfortably.
        bottom: Math.max(24, insets.bottom + 64),
        alignItems: "center",
        gap: 8,
        zIndex: 1000,
      }}
    >
      {toasts.map((item) => (
        <ToastCard key={item.id} item={item} />
      ))}
    </View>
  );
}
