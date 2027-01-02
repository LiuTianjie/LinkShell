import { BlurView } from "expo-blur";
import { fitMenuDepth } from "@linkshell/client-core";
import { MenuView, type MenuAction, type NativeActionEvent } from "@react-native-menu/menu";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, useColorScheme, View, type StyleProp, type ViewStyle } from "react-native";
import { Text } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { Easing, runOnJS, useAnimatedProps, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { haptics } from "@/lib/haptics";
import { MOTION_FAST, MOTION_SLOW, motionEaseOut } from "@/lib/motion";
import { useLocale } from "@/lib/locale";
import { colors, palette } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Icon } from "./icon";
import { useReduceTransparency } from "./glass";

// Menus: the system's UIMenu on iOS; on Android a floating card in the app's
// own style (Android's popup menu is a dated checkbox list). Same props as
// MenuView, so callers don't care which they get.

interface AppMenuProps {
  title?: string;
  actions: MenuAction[];
  onPressAction: (event: NativeActionEvent) => void;
  onOpenMenu?: () => void;
  shouldOpenOnLongPress?: boolean;
  previewBackground?: ViewStyle["backgroundColor"];
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

export interface FloatingMenuHandle {
  open(): void;
}

/**
 * The floating card opened by the caller (a row's own long press), for
 * children that handle their own touches — wrapping them in another Pressable
 * would never see the long press.
 */
export function OwnedFloatingMenu({ handle, ...props }: Omit<AppMenuProps, "shouldOpenOnLongPress"> & { handle: Ref<FloatingMenuHandle> }) {
  return <FloatingMenu {...props} handle={handle} />;
}

/**
 * The new-architecture MenuView always sends an image colour, 0 (clear) when
 * none is given, and the menu tints the symbol with it: every icon came out
 * invisible. Give each one the colour the menu would have used.
 */
function tinted(actions: MenuAction[], dark: boolean): MenuAction[] {
  return actions.map((action) => ({
    ...action,
    ...(action.image && action.imageColor === undefined
      ? { imageColor: (dark ? palette.dark : palette.light)[action.attributes?.destructive ? "danger" : "label"] }
      : {}),
    ...(action.subactions ? { subactions: tinted(action.subactions, dark) } : {}),
  }));
}

/** Fabric's MenuView carries actions and one level of subactions; a deeper row arrives as one that does nothing. */
const FABRIC_MENU_DEPTH = 2;

export function AppMenu(props: AppMenuProps) {
  const dark = useColorScheme() === "dark";
  if (Platform.OS === "ios") {
    return (
      <MenuView
        title={props.title}
        actions={tinted(fitMenuDepth(props.actions, FABRIC_MENU_DEPTH), dark)}
        onPressAction={props.onPressAction}
        onOpenMenu={props.onOpenMenu}
        shouldOpenOnLongPress={props.shouldOpenOnLongPress ?? false}
        style={props.style}
      >
        {props.children}
      </MenuView>
    );
  }
  return <FloatingMenu {...props} />;
}

interface Anchor {
  geometry: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const AnimatedBlur = Animated.createAnimatedComponent(BlurView);
const CARD_MIN = 232;
const CARD_MAX = 272;
/** How far the lifted copy of a row reaches past the row, so its rounded plate has room round the content. */
const PREVIEW_OUTSET = 8;
const GUTTER = 12;

function FloatingMenu({
  title,
  actions,
  onPressAction,
  onOpenMenu,
  shouldOpenOnLongPress,
  previewBackground,
  style,
  children,
  handle,
}: AppMenuProps & { handle?: Ref<FloatingMenuHandle> }) {
  const anchorRef = useRef<View>(null);
  const measurement = useRef(0);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const geometry = [window.width, window.height, insets.top, insets.right, insets.bottom, insets.left].join(":");
  // Native measurement can finish after rotation, dismissal, or unmount.
  useEffect(() => {
    measurement.current += 1;
    setAnchor(null);
    return () => { measurement.current += 1; };
  }, [geometry]);

  const open = () => {
    const request = ++measurement.current;
    anchorRef.current?.measureInWindow((x, y, width, height) => {
      if (request !== measurement.current || width <= 0 || height <= 0) return;
      if (onOpenMenu) onOpenMenu();
      else haptics.selection();
      setAnchor({ geometry, x, y, width, height });
    });
  };
  useImperativeHandle(handle, () => ({ open }));
  return (
    <>
      {handle ? (
        <View ref={anchorRef} collapsable={false} style={style}>
          {children}
        </View>
      ) : (
        <Pressable
          ref={anchorRef}
          onPress={shouldOpenOnLongPress ? undefined : open}
          onLongPress={shouldOpenOnLongPress ? open : undefined}
          style={style}
        >
          {children}
        </Pressable>
      )}
      {anchor && anchor.geometry === geometry ? (
        <MenuPopup
          anchor={anchor}
          previewBackground={previewBackground}
          title={title}
          actions={actions}
          onPressAction={onPressAction}
          dismiss={() => { measurement.current += 1; setAnchor(null); }}
        >
          {handle ? children : null}
        </MenuPopup>
      ) : null}
    </>
  );
}

// Only the open menu allocates animation nodes, even in a list with hundreds of rows.
function MenuPopup({ anchor, previewBackground, title, actions, children, onPressAction, dismiss }: AppMenuProps & {
  anchor: Anchor;
  dismiss: () => void;
}) {
  const { pick } = useLocale();
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState(0);
  const [stack, setStack] = useState<{ title?: string; actions: MenuAction[] }[]>([{ title, actions }]);
  const reduced = useReducedMotion();
  const solid = useReduceTransparency();
  const progress = useSharedValue(reduced ? 1 : 0);
  const closing = useRef(false);
  const show = () => {
    if (!reduced && !closing.current) {
      progress.value = withTiming(1, { duration: MOTION_SLOW, easing: motionEaseOut() });
    }
  };
  // Exiting children of an unmounted native Modal disappear immediately. Keep the
  // modal alive until the reverse animation ends, then dispatch the action once.
  const close = (id?: string) => {
    if (closing.current) return;
    closing.current = true;
    const finish = () => {
      dismiss();
      if (id) onPressAction({ nativeEvent: { event: id } } as NativeActionEvent);
    };
    if (reduced) return finish();
    progress.value = withTiming(0, { duration: MOTION_FAST, easing: Easing.inOut(Easing.quad) }, (finished) => {
      if (finished) runOnJS(finish)();
    });
  };
  const choose = (action: MenuAction) => {
    if (action.subactions?.length) {
      haptics.selection();
      setStack((current) => [...current, { title: action.title, actions: action.subactions! }]);
      return;
    }
    close(action.id);
  };

  const level = stack[stack.length - 1]!;
  const safeLeft = insets.left + GUTTER;
  const safeRight = window.width - insets.right - GUTTER;
  const safeTop = insets.top + GUTTER;
  const safeBottom = window.height - insets.bottom - GUTTER;
  const width = Math.max(0, Math.min(safeRight - safeLeft, Math.max(CARD_MIN, Math.min(anchor.width, CARD_MAX))));
  // Under a full-width row the card hangs from the row's trailing edge, where the thumb is and where
  // the row's own right edge gives it something to line up with; under a small button it starts at the button.
  const trailing = anchor.width > width;
  const left = Math.max(safeLeft, Math.min(trailing ? anchor.x + anchor.width - width : anchor.x, safeRight - width));
  const anchorTop = Math.max(safeTop, Math.min(anchor.y, safeBottom));
  const anchorBottom = Math.max(safeTop, Math.min(anchor.y + anchor.height, safeBottom));
  const below = Math.max(0, safeBottom - anchorBottom - 6);
  const above = Math.max(0, anchorTop - safeTop - 6);
  const openUp = below < 280 && above > below;
  const maxHeight = openUp ? above : below;
  const dark = useColorScheme() === "dark";

  // A tall message can cover the whole viewport. Keep its actions reachable.
  const floating = maxHeight < 120;
  const preview = !!children && !floating;
  const blur = Platform.OS === "ios" && !!children && !solid && !reduced;
  // Animate the native blur intensity so the visual effect view stays fully opaque.
  const blurProps = useAnimatedProps(() => ({ intensity: 28 * progress.value }));
  const fade = useAnimatedStyle(() => ({ opacity: progress.value }));
  const reveal = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateY: (openUp ? 6 : -6) * (1 - progress.value) },
      { scale: 0.95 + progress.value * 0.05 },
    ],
  }));
  // The lifted row fades in where it is: nothing in the app scales on press.
  const lift = useAnimatedStyle(() => ({ opacity: progress.value }));
  const heightLimit = floating ? safeBottom - safeTop : maxHeight;

  return (
    <Modal
      visible
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
      animationType="none"
      onShow={show}
      onRequestClose={() => close()}
    >
      <View style={{ flex: 1 }} accessibilityViewIsModal>
        <Pressable onPress={() => close()} style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel={pick({ zh: "关闭菜单", en: "Close menu", ja: "メニューを閉じる" })} />
        {blur ? <AnimatedBlur pointerEvents="none" tint={dark ? "dark" : "light"} intensity={0} animatedProps={blurProps} style={StyleSheet.absoluteFill} /> : null}
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, fade, { backgroundColor: blur ? "rgba(0,0,0,0.14)" : "rgba(0,0,0,0.28)" }]}
        />
        <Animated.View
          style={[reveal, {
            position: "absolute",
            left,
            width,
            maxHeight: heightLimit,
            transformOrigin: openUp ? "center bottom" : "center top",
            ...(floating ? { bottom: insets.bottom + GUTTER } : openUp ? { bottom: window.height - anchorTop + 6 } : { top: anchorBottom + 6 }),
            borderRadius: radius.card,
            borderCurve: "continuous",
            backgroundColor: colors.cardRaised,
            boxShadow: "0 12px 36px rgba(12,14,30,0.22), 0 2px 6px rgba(12,14,30,0.08)",
            // A shadow doesn't show on black; the edge does.
            borderWidth: dark ? StyleSheet.hairlineWidth : 0,
            borderColor: colors.separator,
            overflow: "hidden",
          }]}
        >
          <View>
            {stack.length > 1 || level.title ? (
              <View onLayout={(event) => setHeaderHeight(event.nativeEvent.layout.height)} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 6 }}>
                {stack.length > 1 ? (
                  <Pressable onPress={() => setStack((current) => current.slice(0, -1))} accessibilityRole="button" accessibilityLabel={pick({ zh: "返回", en: "Back", ja: "戻る" })} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                    <Icon sf="chevron.left" md="arrow_back" size={16} color={colors.secondaryLabel} />
                  </Pressable>
                ) : null}
                {/* Two lines: a title can carry a short note on what the choice does. */}
                <Text numberOfLines={2} style={[type.footnote, { flex: 1, color: colors.secondaryLabel, fontWeight: "600" }]}>
                  {level.title}
                </Text>
              </View>
            ) : null}
            <ScrollView bounces={false} showsVerticalScrollIndicator={false} style={{ maxHeight: Math.max(0, heightLimit - (stack.length > 1 || level.title ? headerHeight : 0)) }} contentContainerStyle={{ paddingVertical: 4 }}>
              {level.actions.map((action, index) => {
                const disabled = action.attributes?.disabled === true;
                const destructive = action.attributes?.destructive === true;
                const checked = action.state === "on";
                return (
                  <View key={action.id ?? index}>
                  {index > 0 ? <View style={{ height: StyleSheet.hairlineWidth, marginLeft: 16, backgroundColor: colors.separator }} /> : null}
                  <Pressable
                    disabled={disabled}
                    accessibilityRole="menuitem"
                    accessibilityState={{ disabled, selected: checked }}
                    onPress={() => choose(action)}
                    android_ripple={{ color: colors.fill as string }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      minHeight: 48,
                      paddingHorizontal: 16,
                      paddingVertical: 8,
                      opacity: disabled ? 0.4 : 1,
                      // A held row is washed with `fill`, as list rows are; Android has its ripple.
                      backgroundColor: pressed && Platform.OS !== "android" ? colors.fill : undefined,
                    })}
                  >
                    <View style={{ flex: 1, gap: 1 }}>
                      <Text
                        numberOfLines={2}
                        style={[
                          type.callout,
                          { color: destructive ? colors.danger : colors.label, fontWeight: checked ? "600" : "400" },
                        ]}
                      >
                        {action.title}
                      </Text>
                      {action.subtitle ? (
                        <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
                          {action.subtitle}
                        </Text>
                      ) : null}
                    </View>
                    {action.subactions?.length ? (
                      <Icon sf="chevron.right" md="chevron_right" size={13} weight="semibold" color={colors.quaternaryLabel} />
                    ) : checked ? (
                      <Icon sf="checkmark" md="check" size={18} color={colors.accent} weight="semibold" />
                    ) : action.image && Platform.OS === "ios" ? (
                      // Actions name SF Symbols; Android's card goes without, as its own menus do.
                      <Icon sf={action.image as never} md="circle" size={17} color={destructive ? colors.danger : colors.label} />
                    ) : null}
                  </Pressable>
                  </View>
                );
              })}
            </ScrollView>
          </View>
        </Animated.View>
        {/* Over the card, so its shadow doesn't fall across the row. */}
        {preview ? (
          <Animated.View
            pointerEvents="none"
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            style={[lift, {
              backgroundColor: previewBackground,
              // A hairline short of the row's height: the row's own divider stays behind.
              position: "absolute", left: anchor.x - PREVIEW_OUTSET, top: anchor.y, width: anchor.width + PREVIEW_OUTSET * 2, height: anchor.height - StyleSheet.hairlineWidth,
              paddingHorizontal: PREVIEW_OUTSET,
              borderRadius: radius.control, borderCurve: "continuous", overflow: "hidden",
            }]}
          >
            {children}
          </Animated.View>
        ) : null}
      </View>
    </Modal>
  );
}
