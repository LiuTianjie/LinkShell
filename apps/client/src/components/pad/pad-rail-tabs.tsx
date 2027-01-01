import { router } from "expo-router";
import { TabList, TabSlot, Tabs, TabTrigger, type TabTriggerSlotProps } from "expo-router/ui";
import { createContext, forwardRef, use, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, View, type View as RNView } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "@/components/fixed-text";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import type { FloatingTab } from "../floating-tabs";
import { Icon } from "../icon";
import { sidebarControls } from "./pad-sidebar-controls";
import { PAD_SPRING_SNAPPY, PadActiveBounce, PadSpringPressable } from "./pad-motion";

/** Minimum window width where iPad uses the vertical left navigation rail instead of a bottom bar. */
const PAD_RAIL_BREAKPOINT = 680;
const PAD_RAIL_WIDTH = 56;
const PAD_BOTTOM_BAR_HEIGHT = 54;

interface PadTabsLayout {
  rail: boolean;
  tabs: FloatingTab[];
}

const PadTabsContext = createContext<PadTabsLayout | null>(null);

/** Wide iPad navigation, integrated into the sidebar on Home. */
export function usePadRail(): boolean {
  return use(PadTabsContext)?.rail === true;
}

/** True when the current screen runs inside `PadTabs` (regardless of current rail vs narrow width). */
export function useHasPadTabs(): boolean {
  return use(PadTabsContext) !== null;
}

const RailTabButton = forwardRef<RNView, TabTriggerSlotProps & { tab: FloatingTab; rail: boolean; compact?: boolean }>(function RailTabButton(
  { tab, rail, compact = false, isFocused, onPress, onLongPress, style: _style, ...props },
  ref,
) {
  const { pick } = useLocale();
  const icon = isFocused && tab.selectedIcon ? tab.selectedIcon : tab.icon;
  const tint = isFocused ? colors.accent : colors.secondaryLabel;
  const a11yLabel = tab.badge
    ? pick({
        zh: `${tab.label}，${tab.badge} 项待处理`,
        en: `${tab.label}, ${tab.badge} pending`,
        ja: `${tab.label}、${tab.badge} 件保留中`,
      })
    : tab.label;

  if (rail) {
    return (
      <PadSpringPressable
        {...props}
        ref={ref}
        onPress={(event) => {
          if (!isFocused) haptics.selection();
          onPress?.(event);
        }}
        onLongPress={onLongPress}
        accessibilityRole="tab"
        accessibilityState={{ selected: isFocused }}
        accessibilityLabel={a11yLabel}
        hitSlop={compact ? 4 : undefined}
        style={compact ? [sidebarControls.button, isFocused && sidebarControls.active] : {
          width: 44,
          height: 44,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <PadActiveBounce active={Boolean(isFocused)}>
          <View>
            <Icon {...icon} size={compact ? 15 : 22} color={tint} weight={isFocused && !compact ? "semibold" : "regular"} />
            {tab.badge ? (
              <View
                style={{
                  position: "absolute",
                  top: compact ? -11 : -5,
                  right: compact ? -10 : -9,
                  minWidth: 16,
                  height: 16,
                  paddingHorizontal: 4,
                  borderRadius: 8,
                  backgroundColor: colors.waitingFill,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={[type.caption2, { color: colors.onAccent, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>
                  {tab.badge > 99 ? "99+" : tab.badge}
                </Text>
              </View>
            ) : null}
          </View>
        </PadActiveBounce>
      </PadSpringPressable>
    );
  }
  return (
    <Pressable
      {...props}
      ref={ref}
      onPress={(event) => {
        if (!isFocused) haptics.selection();
        onPress?.(event);
      }}
      onLongPress={onLongPress}
      accessibilityRole="tab"
      accessibilityState={{ selected: isFocused }}
      accessibilityLabel={a11yLabel}
      style={({ pressed }) => ({
        flex: 1,
        height: PAD_BOTTOM_BAR_HEIGHT,
        alignItems: "center",
        justifyContent: "center",
        gap: 3,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <View>
        <Icon {...icon} size={21} color={tint} weight={isFocused ? "semibold" : "regular"} />
        {tab.badge ? (
          <View
            style={{
              position: "absolute",
              top: -4,
              right: -9,
              minWidth: 16,
              height: 16,
              paddingHorizontal: 4,
              borderRadius: 8,
              backgroundColor: colors.waitingFill,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={[type.caption2, { color: colors.onAccent, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>
              {tab.badge > 99 ? "99+" : tab.badge}
            </Text>
          </View>
        ) : null}
      </View>
      <Text numberOfLines={1} style={[type.caption2, { fontWeight: isFocused ? "600" : "500", color: tint }]}>
        {tab.label}
      </Text>
    </Pressable>
  );
});

const RailFocusReporter = forwardRef<
  RNView,
  TabTriggerSlotProps & { tab: FloatingTab; rail: boolean; index: number; onFocused: (index: number) => void }
>(function RailFocusReporter({ index, onFocused, ...props }, ref) {
  useEffect(() => {
    if (props.isFocused) onFocused(index);
  }, [index, onFocused, props.isFocused]);
  return <RailTabButton ref={ref} {...props} />;
});

/** Reuse the registered tab actions so badges, focus and navigation history stay in sync. */
export function PadSidebarNavigation() {
  const layout = use(PadTabsContext);
  const insets = useSafeAreaInsets();
  const { t } = useLocale();
  if (!layout?.rail) return null;
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", justifyContent: "space-between",
      paddingHorizontal: 8, paddingTop: 8, paddingBottom: Math.max(8, insets.bottom),
      borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.fill,
    }}>
      <PadSpringPressable
        accessibilityRole="button"
        accessibilityLabel={t("nav.account")}
        onPress={() => {
          haptics.selection();
          router.push("/account");
        }}
        hitSlop={4}
        style={sidebarControls.button}
      >
        <Icon sf="person" md="person_outline" size={15} color={colors.secondaryLabel} />
      </PadSpringPressable>
      <View style={sidebarControls.group}>
        {layout.tabs.map((tab) => (
          <TabTrigger key={tab.name} name={tab.name} asChild>
            <RailTabButton tab={tab} rail compact />
          </TabTrigger>
        ))}
      </View>
    </View>
  );
}

const RAIL_SLOT_PITCH = 50;

/**
 * iPad top-level navigation: uses a slim vertical left rail on regular/landscape widths so the
 * scarce vertical axis stays dedicated to content, and falls back to a compact bottom bar in
 * narrow Slide Over / Split View windows without remounting the tab slot.
 */
export function PadTabs({ tabs }: { tabs: FloatingTab[] }) {
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { t } = useLocale();
  const reduced = useReducedMotion();
  const rail = width >= PAD_RAIL_BREAKPOINT;
  const layout = useMemo<PadTabsLayout>(() => ({ rail, tabs }), [rail, tabs]);
  const [focused, setFocused] = useState(0);
  const integrated = rail && tabs[focused]?.name === "(home)";
  const pillY = useSharedValue(0);
  const railPaddingTop = Math.max(8, insets.top + 6);

  useEffect(() => {
    const target = focused * RAIL_SLOT_PITCH;
    if (reduced) pillY.value = target;
    else pillY.value = withSpring(target, PAD_SPRING_SNAPPY);
  }, [focused, pillY, reduced]);

  const railPillStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: pillY.value }],
  }));

  return (
    <PadTabsContext value={layout}>
      <Tabs style={{ flex: 1, flexDirection: rail ? "row" : "column-reverse", backgroundColor: colors.background }}>
        <TabList
          style={
            rail
              ? {
                  display: integrated ? "none" : "flex",
                  flexDirection: "column",
                  justifyContent: "flex-start",
                  alignItems: "center",
                  gap: 6,
                  width: PAD_RAIL_WIDTH + insets.left,
                  paddingLeft: insets.left,
                  paddingTop: railPaddingTop,
                  paddingBottom: Math.max(12, insets.bottom),
                  backgroundColor: colors.background,
                  borderRightWidth: StyleSheet.hairlineWidth,
                  borderRightColor: colors.separator,
                }
              : {
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  height: PAD_BOTTOM_BAR_HEIGHT + insets.bottom,
                  paddingBottom: insets.bottom,
                  paddingLeft: Math.max(8, insets.left),
                  paddingRight: Math.max(8, insets.right),
                  backgroundColor: colors.card,
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: colors.separator,
                }
          }
        >
          {rail ? (
            <Animated.View
              pointerEvents="none"
              style={[
                {
                  position: "absolute",
                  top: railPaddingTop + 2,
                  left: insets.left + (PAD_RAIL_WIDTH - 40) / 2,
                  width: 40,
                  height: 40,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  backgroundColor: colors.accentSoft,
                },
                railPillStyle,
              ]}
            />
          ) : null}
          {tabs.map((tab, index) => (
            <TabTrigger key={tab.name} name={tab.name} href={tab.href as never} asChild>
              <RailFocusReporter tab={tab} rail={rail} index={index} onFocused={setFocused} />
            </TabTrigger>
          ))}
          {rail ? (
            <PadSpringPressable
              accessibilityRole="button"
              accessibilityLabel={t("nav.account")}
              onPress={() => {
                haptics.selection();
                router.push("/account");
              }}
              hitSlop={4}
              style={{
                marginTop: "auto",
                width: 44,
                height: 44,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  backgroundColor: colors.fill,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon sf="person" md="person_outline" size={16} color={colors.secondaryLabel} />
              </View>
            </PadSpringPressable>
          ) : null}
        </TabList>
        <View style={{ flex: 1, minWidth: 0, backgroundColor: colors.background, overflow: "hidden" }}>
          <TabSlot />
        </View>
      </Tabs>
    </PadTabsContext>
  );
}
