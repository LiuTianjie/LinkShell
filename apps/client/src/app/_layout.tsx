import "@/lib/crypto-polyfill";
import "@/lib/theme-preference";
import { DarkTheme, DefaultTheme, ThemeProvider } from "expo-router/react-navigation";
import { Stack } from "expo-router/stack";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo } from "react";
import { Platform, useColorScheme } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { nativeStatusBar } from "@/lib/native-status-bar";
import { ClientProvider } from "@/lib/client";
import { ScreenSessionProvider } from "@/lib/screen-session";
import { AndroidAttentionSync } from "@/components/android-attention-sync";
import { ErrorBoundary } from "@/components/error-boundary";
import { fixedHeaderFontSize } from "@/components/headers";
import { IOSAttentionSync } from "@/components/ios-attention-sync";
import { LanDiscoverySync } from "@/components/lan-discovery-sync";
import { LiveActivityActionNavigation } from "@/components/live-activity-action-navigation";
import { NotificationActionSync } from "@/components/notification-action-sync";
import { ShortcutUrlHandler } from "@/components/shortcut-url-handler";
import { ToastHost } from "@/components/toast-host";
import { useLocale } from "@/lib/locale";
import { headerBarMaterial } from "@/lib/bar-material";
import { initObservability } from "@/lib/observability";
import { colors, palette } from "@/theme/colors";
import { radius, type } from "@/theme/type";

export const unstable_settings = {
  // Keep a home screen beneath Live Activity deep links, including cold launches.
  anchor: "(tabs)",
};

const light = { ...DefaultTheme, colors: { ...DefaultTheme.colors, primary: palette.light.accent, background: "#f2f2f7" } };
const dark = { ...DarkTheme, colors: { ...DarkTheme.colors, primary: palette.dark.accent, background: "#000000" } };

// Sheets hold forms and lists, so they get the app's solid grouped background:
// iOS's glass material would show the page behind through every field.
export default function RootLayout() {
  const scheme = useColorScheme();
  const isDark = scheme === "dark";
  const { t, pick } = useLocale();
  useEffect(() => {
    // Strictly opt-in: no-op unless both EXPO_PUBLIC_LUMA_EYE_URL and EXPO_PUBLIC_LUMA_EYE_KEY are set.
    initObservability();
  }, []);
  const isPad = Platform.OS === "ios" && Platform.isPad;
  const padDetents = (detents: number[] | "fitToContents", initial?: number) =>
    isPad ? {} : { sheetAllowedDetents: detents, ...(initial !== undefined ? { sheetInitialDetentIndex: initial } : {}) };
  // Derive theme-dependent options reactively instead of keying/remounting `<Stack>`,
  // which would wipe the user's navigation stack and local screen state on Android theme toggle.
  const sheetContent = useMemo(
    () => ({ backgroundColor: colors.sheet }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `colors.sheet` is a getter reading system scheme on Android.
    [isDark],
  );
  const stackScreenOptions = useMemo(
    () => ({
      headerBackButtonDisplayMode: "minimal" as const,
      // Native "auto" can read the device style even when the app overrides it.
      ...(nativeStatusBar ? ({ statusBarStyle: isDark ? "light" : "dark", statusBarHidden: false } as const) : {}),
      headerStyle: { backgroundColor: colors.background as string },
      // Back arrows and bar glyphs are chrome: neutral, like every other glyph. The accent is for a page's own action.
      headerTintColor: colors.label as string,
      ...(Platform.OS === "android"
        ? {
            headerTintColor: colors.label as string,
            headerTitleStyle: {
              fontSize: fixedHeaderFontSize(type.title3.fontSize),
              fontWeight: "600" as const,
              color: colors.label as string,
            },
            contentStyle: { backgroundColor: colors.background },
          }
        : {}),
    }),
    [isDark],
  );
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.background }}>
      <KeyboardProvider>
        <ThemeProvider value={isDark ? dark : light}>
          <ErrorBoundary source="root">
            <ClientProvider>
            <ScreenSessionProvider>
            {Platform.OS === "ios" ? <IOSAttentionSync /> : null}
            {Platform.OS === "ios" ? <LiveActivityActionNavigation /> : null}
            {Platform.OS === "android" ? <AndroidAttentionSync /> : null}
            <LanDiscoverySync />
            <NotificationActionSync />
            <ShortcutUrlHandler />
            {!nativeStatusBar ? <StatusBar style={scheme ? (isDark ? "light" : "dark") : "auto"} /> : null}
            <Stack screenOptions={stackScreenOptions}>
                {/* Its title is what a pushed page's back button says to VoiceOver: not the group's "(tabs)". */}
                <Stack.Screen name="(tabs)" options={{ headerShown: false, title: pick({ zh: "返回", en: "Back", ja: "戻る" }) }} />
                <Stack.Screen name="usage" options={{ title: t("nav.usage") }} />
                <Stack.Screen name="activity" options={{ title: pick({ zh: "任务", en: "Activity", ja: "アクティビティ" }) }} />
                <Stack.Screen name="acp" options={{ title: "ACP", contentStyle: sheetContent }} />
                <Stack.Screen name="session/[id]/index" options={{ title: "", headerTransparent: true, headerStyle: { backgroundColor: "transparent" }, headerShadowVisible: false }} />
                <Stack.Screen name="session/[id]/workflow/[call]" options={{ title: pick({ zh: "工作流", en: "Workflow", ja: "ワークフロー" }) }} />
                <Stack.Screen name="session/[id]/workflows" options={{ title: pick({ zh: "工作流", en: "Workflows", ja: "ワークフロー" }) }} />
                <Stack.Screen name="session/[id]/workflow-agent/[call]" options={{ title: pick({ zh: "Agent 详情", en: "Agent Detail", ja: "サブエージェントの詳細" }), headerShadowVisible: false }} />
                <Stack.Screen
                  name="session/[id]/changes"
                  options={{ title: t("nav.changes"), headerTransparent: Platform.OS === "ios", headerShadowVisible: false, ...headerBarMaterial() }}
                />
                <Stack.Screen
                  name="session/[id]/mcp"
                  options={{ title: pick({ zh: "MCP 应用", en: "MCP Apps", ja: "MCP アプリ" }) }}
                />
                <Stack.Screen
                  name="session/[id]/swarm"
                  options={{ title: pick({ zh: "Swarm 看板", en: "Swarm Board", ja: "Swarm ボード" }) }}
                />
                <Stack.Screen
                  name="session/[id]/agent/[call]"
                  options={{
                    presentation: "formSheet",
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.62, 1], 0),
                    sheetCornerRadius: radius.panel,
                    sheetExpandsWhenScrolledToEdge: true,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen
                  name="session/[id]/agents"
                  options={{
                    presentation: "formSheet",
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.62, 1], 0),
                    sheetCornerRadius: radius.panel,
                    sheetExpandsWhenScrolledToEdge: true,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen
                  name="session/[id]/commands"
                  options={{
                    presentation: "formSheet",
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.92]),
                    // The list scrolls inside the sheet; the search field stays put.
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen name="session/[id]/task/[task]" options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents([0.92]), sheetExpandsWhenScrolledToEdge: false, sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }} />
                <Stack.Screen
                  name="session/[id]/goal"
                  options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents([0.92]), sheetExpandsWhenScrolledToEdge: false, sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }}
                />
                <Stack.Screen
                  name="session/[id]/side"
                  options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents([0.62, 0.92], 1), sheetExpandsWhenScrolledToEdge: false, sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }}
                />
                <Stack.Screen
                  name="session/[id]/settings"
                  // A few rows: the sheet is as tall as they are.
                  options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents("fitToContents"), sheetExpandsWhenScrolledToEdge: false, sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }}
                />
                <Stack.Screen
                  name="new"
                  options={{
                    presentation: "formSheet",
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.92]),
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen
                  name="browse"
                  options={{
                    presentation: "formSheet",
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.92]),
                    // The list scrolls inside the sheet; the header stays put.
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen
                  name="pair"
                  options={{
                    presentation: "formSheet",
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.92]),
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen name="preview" options={{ title: t("nav.ports") }} />
                <Stack.Screen
                  name="rename"
                  options={{
                    presentation: "formSheet",
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.42]),
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen name="archived" options={{ title: t("nav.archived") }} />
                <Stack.Screen name="rename-computer" options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents([0.5]), sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }} />
                <Stack.Screen name="unlock" options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents([0.5]), sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }} />
                <Stack.Screen name="desktop-unlock" options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents([0.65, 0.92], 0), sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }} />
                <Stack.Screen
                  name="screen"
                  options={{
                    title: t("nav.screen"),
                    headerTransparent: true,
                    headerStyle: { backgroundColor: Platform.OS === "ios" ? "transparent" : "#000000" },
                    headerShadowVisible: false,
                    headerTintColor: "#ffffff",
                    headerTitleStyle: { color: "#ffffff" },
                    contentStyle: { backgroundColor: "#000000" },
                    ...(Platform.OS === "ios" ? { unstable_nativeProps: { headerConfig: { experimental_userInterfaceStyle: "dark" } } } : {}),
                  }}
                />
                <Stack.Screen
                  name="ports"
                  options={{
                    presentation: "formSheet",
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetGrabberVisible: !isPad,
                    ...padDetents("fitToContents"),
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen name="computer-details" options={{ presentation: "formSheet", sheetGrabberVisible: !isPad, ...padDetents([0.78, 1]), sheetCornerRadius: radius.panel, contentStyle: sheetContent, headerShown: true }} />
                <Stack.Screen
                  name="dive-settings"
                  options={{
                    presentation: "formSheet",
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.75, 1]),
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen
                  name="computers"
                  options={{
                    presentation: "formSheet",
                    sheetGrabberVisible: !isPad,
                    // As tall as the list: two computers don't need half the screen.
                    ...padDetents("fitToContents"),
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
                <Stack.Screen name="dictation/[section]" options={{ title: "", headerStyle: { backgroundColor: colors.background as string }, headerShadowVisible: false }} />
                <Stack.Screen name="dictation" options={{ headerStyle: { backgroundColor: colors.background as string }, title: pick({ zh: "离线听写", en: "Offline dictation", ja: "オフライン音声入力" }), headerLargeTitleEnabled: false, headerTransparent: false, headerShadowVisible: false }} />
                <Stack.Screen name="sign-in" options={{ title: pick({ zh: "登录", en: "Sign in", ja: "サインイン" }), headerStyle: { backgroundColor: colors.background as string }, headerShadowVisible: false }} />
                <Stack.Screen name="account" options={{ title: pick({ zh: "设置", en: "Settings", ja: "設定" }), headerStyle: { backgroundColor: colors.background as string }, headerLargeTitleEnabled: false, headerTransparent: false, headerShadowVisible: false }} />
                <Stack.Screen
                  name="connect"
                  options={{
                    presentation: "formSheet",
                    sheetExpandsWhenScrolledToEdge: false,
                    sheetGrabberVisible: !isPad,
                    ...padDetents([0.6, 0.92]),
                    sheetCornerRadius: radius.panel,
                    contentStyle: sheetContent,
                    headerShown: true,
                  }}
                />
              </Stack>
              <ToastHost />
            </ScreenSessionProvider>
          </ClientProvider>
          </ErrorBoundary>
        </ThemeProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
