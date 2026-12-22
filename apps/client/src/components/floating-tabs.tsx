import { BlurTargetView, BlurView } from "expo-blur";
import { TabList, TabSlot, Tabs, TabTrigger, type TabTriggerSlotProps } from "expo-router/ui";
import { createContext, forwardRef, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, useColorScheme, View, type View as RNView } from "react-native";
import { Text } from "@/components/fixed-text";
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { colors, palette } from "@/theme/colors";
import { type } from "@/theme/type";
import { Icon, type IconProps } from "./icon";

// A floating capsule tab bar for Android (and anywhere without native liquid
// glass tabs): content blurs underneath it and a pill slides to the selected
// tab, so it reads like the iOS 26 bar rather than a Material bottom nav.

export const TAB_BAR_HEIGHT = 64;
export const FLOATING_TABS_MAX_WIDTH = 420;
const SIDE_MARGIN = 24;
const GAP_BELOW = 10;

export function floatingTabsHorizontalInsets(windowWidth: number, insetLeft: number, insetRight: number) {
  const minSideLeft = Math.max(SIDE_MARGIN, insetLeft + 12);
  const minSideRight = Math.max(SIDE_MARGIN, insetRight + 12);
  const availableWidth = Math.max(0, windowWidth - minSideLeft - minSideRight);
  const capsuleWidth = Math.min(availableWidth, FLOATING_TABS_MAX_WIDTH);
  const extraInset = Math.max(0, (availableWidth - capsuleWidth) / 2);
  return {
    left: minSideLeft + extraInset,
    right: minSideRight + extraInset,
  };
}

interface FloatingTabsVisibility {
  hidden: boolean;
  setHidden(owner: object, hidden: boolean): void;
}

const FloatingTabsVisibilityContext = createContext<FloatingTabsVisibility | null>(null);

/** Hide the Android floating capsule while a full-screen detail pane covers a tab (e.g. folded mid-session). */
export function useHideFloatingTabs(hidden: boolean) {
  const ctx = use(FloatingTabsVisibilityContext);
  const owner = useRef({}).current;
  useEffect(() => {
    if (!ctx) return;
    ctx.setHidden(owner, hidden);
    return () => {
      ctx.setHidden(owner, false);
    };
  }, [ctx, owner, hidden]);
}

/**
 * iOS's native tab bar above the home indicator. A list that doesn't let the system inset it
 * (contentInsetAdjustmentBehavior "never") leaves this, plus the safe area, itself.
 */
export const IOS_TAB_BAR_HEIGHT = 49;

/** Space scroll views should leave under their content for the floating bar. */
export function useFloatingTabInset(): number {
  const insets = useSafeAreaInsets();
  const ctx = use(FloatingTabsVisibilityContext);
  if (Platform.OS === "ios" || ctx?.hidden) return 0;
  return TAB_BAR_HEIGHT + GAP_BELOW + insets.bottom + 8;
}

export interface FloatingTab {
  name: string;
  href: string;
  label: string;
  icon: Pick<IconProps, "sf" | "md">;
  selectedIcon?: Pick<IconProps, "sf" | "md">;
  badge?: number;
}

/** A state change: short and ease-out, no overshoot. */
const SLIDE = { duration: 180, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System };

const TabButton = forwardRef<RNView, TabTriggerSlotProps & { tab: FloatingTab }>(function TabButton(
  { tab, isFocused, onPress, onLongPress, style: _style, ...props },
  ref,
) {
  const { pick } = useLocale();
  const icon = isFocused && tab.selectedIcon ? tab.selectedIcon : tab.icon;
  const tint = isFocused ? colors.accent : colors.secondaryLabel;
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
      accessibilityLabel={tab.badge ? pick({ zh: `${tab.label}，${tab.badge} 项待处理`, en: `${tab.label}, ${tab.badge} waiting`, ja: `${tab.label}、${tab.badge} 件の確認待ち` }) : tab.label}
      android_ripple={{ color: "transparent" }}
      style={{ flex: 1, height: TAB_BAR_HEIGHT, alignItems: "center", justifyContent: "center", gap: 3 }}
    >
      <View>
        <Icon {...icon} size={24} color={tint} weight={isFocused ? "semibold" : "regular"} />
        {tab.badge ? (
          <View
            style={{
              position: "absolute",
              top: -4,
              left: 16,
              minWidth: 18,
              height: 18,
              paddingHorizontal: 5,
              borderRadius: 9,
              // It counts sessions waiting on the user: their amber, not an error's red.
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
      <Text style={[type.caption2, { fontWeight: isFocused ? "600" : "500", color: tint }]}>{tab.label}</Text>
    </Pressable>
  );
});

/** The capsule itself: blur, hairline, shadow, and the sliding selection pill. */
function Capsule({ tabs, focused, blurTarget }: { tabs: FloatingTab[]; focused: number; blurTarget: React.RefObject<RNView | null> }) {
  const dark = useColorScheme() === "dark";
  const [width, setWidth] = useState(0);
  const slot = width > 0 ? (width - 12) / tabs.length : 0;
  const x = useSharedValue(0);

  useEffect(() => {
    if (slot > 0) x.value = withTiming(focused * slot, SLIDE);
  }, [focused, slot, x]);

  const pill = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));

  return (
    <View
      onLayout={(event) => {
        const next = event.nativeEvent.layout.width;
        if (next !== width) {
          setWidth(next);
          x.value = focused * ((next - 12) / tabs.length);
        }
      }}
      style={{
        height: TAB_BAR_HEIGHT,
        borderRadius: TAB_BAR_HEIGHT / 2,
        overflow: "hidden",
        boxShadow: dark ? "0 8px 28px rgba(0,0,0,0.55)" : "0 8px 28px rgba(20,24,60,0.16)",
      }}
    >
      <BlurView
        blurTarget={blurTarget}
        blurMethod="dimezisBlurViewSdk31Plus"
        tint={dark ? "dark" : "light"}
        intensity={70}
        style={{ position: "absolute", inset: 0 }}
      />
      {/* Frosted wash: keeps labels legible over busy content and is the whole look where blur is unavailable. */}
      <View
        style={{
          position: "absolute",
          inset: 0,
          backgroundColor: (dark ? palette.dark : palette.light).chromeWash,
          borderRadius: TAB_BAR_HEIGHT / 2,
          borderWidth: 0.5,
          borderColor: (dark ? palette.dark : palette.light).chromeBorder,
        }}
      />
      {slot > 0 ? (
        <Animated.View
          style={[
            {
              position: "absolute",
              top: 6,
              left: 6,
              width: slot,
              height: TAB_BAR_HEIGHT - 12,
              borderRadius: (TAB_BAR_HEIGHT - 12) / 2,
              backgroundColor: (dark ? palette.dark : palette.light).chromeSelected,
            },
            pill,
          ]}
        />
      ) : null}
    </View>
  );
}

/** Headless expo-router tabs with the floating capsule. */
export function FloatingTabs({ tabs }: { tabs: FloatingTab[] }) {
  // Subscribe to scheme changes so Android literal colors refresh without remounting the tab tree.
  useColorScheme();
  const insets = useSafeAreaInsets();
  const target = useRef<RNView | null>(null);
  const [focused, setFocused] = useState(0);
  const hiddenOwners = useRef(new Set<object>());
  const [hidden, setHiddenState] = useState(false);

  const setHidden = useCallback((owner: object, nextHidden: boolean) => {
    const had = hiddenOwners.current.has(owner);
    if (nextHidden === had) return;
    if (nextHidden) hiddenOwners.current.add(owner);
    else hiddenOwners.current.delete(owner);
    setHiddenState(hiddenOwners.current.size > 0);
  }, []);

  const visibility = useMemo<FloatingTabsVisibility>(() => ({ hidden, setHidden }), [hidden, setHidden]);
  const { width: windowWidth } = useWindowDimensions();
  const { left: sideLeft, right: sideRight } = floatingTabsHorizontalInsets(windowWidth, insets.left, insets.right);

  return (
    <FloatingTabsVisibilityContext value={visibility}>
      <Tabs style={{ flex: 1 }}>
        {/* The blur target takes no colour props; the page colour lives inside it. */}
        <BlurTargetView ref={target} style={{ flex: 1 }}>
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <TabSlot />
          </View>
        </BlurTargetView>
        <TabList
          pointerEvents={hidden ? "none" : "auto"}
          accessibilityElementsHidden={hidden}
          importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
          style={{
            position: "absolute",
            left: sideLeft,
            right: sideRight,
            bottom: insets.bottom + GAP_BELOW,
            height: TAB_BAR_HEIGHT,
            flexDirection: "row",
            paddingHorizontal: 6,
            display: hidden ? "none" : "flex",
          }}
        >
          <View pointerEvents="none" style={{ position: "absolute", inset: 0 }}>
            <Capsule tabs={tabs} focused={focused} blurTarget={target} />
          </View>
          {tabs.map((tab, index) => (
            <TabTrigger key={tab.name} name={tab.name} href={tab.href as never} asChild>
              <FocusReporter tab={tab} onFocused={() => setFocused(index)} />
            </TabTrigger>
          ))}
        </TabList>
      </Tabs>
    </FloatingTabsVisibilityContext>
  );
}

/** Passes the trigger through and tells the capsule which tab is selected. */
const FocusReporter = forwardRef<RNView, TabTriggerSlotProps & { tab: FloatingTab; onFocused: () => void }>(function FocusReporter(
  { onFocused, ...props },
  ref,
) {
  useEffect(() => {
    if (props.isFocused) onFocused();
  }, [props.isFocused, onFocused]);
  return <TabButton ref={ref} {...props} />;
});
