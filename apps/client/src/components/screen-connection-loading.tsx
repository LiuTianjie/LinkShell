import { useEffect, useLayoutEffect, useState } from "react";
import { ActivityIndicator, ScrollView, View } from "react-native";
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { Text } from "./fixed-text";
import { Button } from "./button";
import type { ScreenConnectStage } from "@/lib/screen-connect-state";
import { useLocale } from "@/lib/locale";
import brandColors from "@/theme/brand-colors.json";
import { radius, type } from "@/theme/type";

// The screen page is black in both appearances: the dark half of each pair.
const ACCENT = brandColors.accent[1];
const SECONDARY = brandColors.secondaryLabel[1];
const TERTIARY = brandColors.tertiaryLabel[1];
const LOADING_BG = "#08090e";
const FADE_OUT_MS = 220;

function ScreenConnectionLoading({ stage, onRetry, onCancel, top, bottom }: {
  stage: ScreenConnectStage;
  onRetry: () => void;
  onCancel?: () => void;
  top: number;
  bottom: number;
}) {
  const { pick, t } = useLocale();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 12000);
    return () => clearTimeout(timer);
  }, []);
  const receiving = stage !== "connecting";
  return (
    <ScrollView contentInsetAdjustmentBehavior="never" contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 28, paddingTop: top + 28, paddingBottom: bottom + 48 }}>
      <View style={{ width: "100%", maxWidth: 340, alignItems: "center" }}>
        <View accessible={false} style={{ alignItems: "center", marginBottom: 28 }}>
          {/* Connecting is a spinner, as everywhere a link is being made. */}
          <View style={{ width: 96, height: 60, borderWidth: 1, borderColor: TERTIARY, borderRadius: radius.control, borderCurve: "continuous", alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator color={SECONDARY} />
          </View>
          <View style={{ width: 1, height: 9, backgroundColor: TERTIARY }} />
          <View style={{ width: 26, height: 1, backgroundColor: TERTIARY }} />
        </View>
        <View accessibilityLiveRegion="polite" style={{ alignItems: "center", gap: 10 }}>
          <Text style={[type.headline, { color: "#f4f4f7" }]}>{receiving ? pick({ zh: "正在接收画面", en: "Receiving picture", ja: "画面を受信中" }) : pick({ zh: "正在连接电脑", en: "Connecting to computer", ja: "コンピュータに接続中" })}</Text>
          <Text style={[type.footnote, { color: SECONDARY, textAlign: "center" }]}>
            {slow
              ? pick({ zh: "这次连接耗时较长。可以继续等待、重新连接，或先返回。", en: "This is taking longer than usual. Keep waiting, reconnect, or go back.", ja: "接続に時間がかかっています。このまま待つか、再接続するか、戻ってください。" })
              : receiving
                ? pick({ zh: "电脑已响应，画面准备好后会自动显示。", en: "The computer responded. The picture appears once it's ready.", ja: "コンピュータが応答しました。準備ができると画面が表示されます。" })
                : pick({ zh: "正在建立屏幕连接，画面会自动显示。", en: "Setting up the screen connection. The picture appears automatically.", ja: "画面への接続を確立中です。画面は自動で表示されます。" })}
          </Text>
        </View>
        {/* The steps share the row: in English or Japanese at 320 pt they wrap inside their own slot instead of running off both edges. */}
        <View accessible={false} style={{ alignSelf: "stretch", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, marginTop: 24 }}>
          <Text style={[type.caption, { flexShrink: 1, textAlign: "center", color: receiving ? SECONDARY : ACCENT }]}>{pick({ zh: "连接电脑", en: "Connect", ja: "接続" })}</Text>
          <View style={{ width: 24, height: 1, flexShrink: 0, backgroundColor: "rgba(255,255,255,0.12)" }} />
          <Text style={[type.caption, { flexShrink: 1, textAlign: "center", color: stage === "live" ? SECONDARY : receiving ? ACCENT : TERTIARY }]}>{pick({ zh: "接收画面", en: "Receive", ja: "受信" })}</Text>
          <View style={{ width: 24, height: 1, flexShrink: 0, backgroundColor: "rgba(255,255,255,0.12)" }} />
          <Text style={[type.caption, { flexShrink: 1, textAlign: "center", color: stage === "live" ? ACCENT : TERTIARY }]}>{pick({ zh: "显示桌面", en: "Display", ja: "表示" })}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 24 }}>
          {slow ? <Button title={t("connection.reconnect")} variant="tonal" size="small" onPress={onRetry} /> : null}
          {onCancel ? <Button title={pick({ zh: "返回", en: "Back", ja: "戻る" })} variant="plain" size="small" onPress={onCancel} /> : null}
        </View>
      </View>
    </ScrollView>
  );
}

/**
 * Single unified connecting overlay that mounts once per user connection attempt, stays steady
 * across internal transport fallbacks, and fades out once when actual video frames are ready.
 */
export function ScreenConnectionLoadingOverlay({
  active,
  fadeOut,
  attempt,
  stage,
  onRetry,
  onCancel,
  top,
  bottom,
}: {
  active: boolean;
  fadeOut: boolean;
  attempt: number;
  stage: ScreenConnectStage;
  onRetry: () => void;
  onCancel?: () => void;
  top: number;
  bottom: number;
}) {
  const reducedMotion = useReducedMotion();
  const [rendered, setRendered] = useState(active);
  const opacity = useSharedValue(1);

  useLayoutEffect(() => {
    if (active) {
      opacity.value = 1;
      setRendered(true);
      return;
    }
    if (!rendered) return;
    if (!fadeOut || reducedMotion) {
      opacity.value = 0;
      setRendered(false);
      return;
    }
    opacity.value = withTiming(0, {
      duration: FADE_OUT_MS,
      easing: Easing.out(Easing.cubic),
      reduceMotion: ReduceMotion.System,
    });
    const timer = setTimeout(() => {
      setRendered(false);
    }, FADE_OUT_MS + 30);
    return () => clearTimeout(timer);
  }, [active, fadeOut, opacity, reducedMotion, rendered]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  if (!active && !rendered) return null;

  return (
    <Animated.View
      pointerEvents={active ? "auto" : "none"}
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? "auto" : "no-hide-descendants"}
      style={[{ position: "absolute", inset: 0, backgroundColor: LOADING_BG }, animatedStyle]}
    >
      <ScreenConnectionLoading
        key={attempt}
        stage={stage}
        onRetry={onRetry}
        onCancel={onCancel}
        top={top}
        bottom={bottom}
      />
    </Animated.View>
  );
}
