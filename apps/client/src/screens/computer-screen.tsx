import { router, Stack, useIsFocused } from "expo-router";
import { useEffect, useState } from "react";
import { Platform, RefreshControl, ScrollView, useColorScheme, View } from "react-native";
import { AppMenu } from "@/components/app-menu";
import { ComputerList, type ComputerAction } from "@/components/computer-list";
import { StatusBarFade, TabAction, TabActionIcon, TabHeading } from "@/components/page-header";
import { HeaderActions } from "@/components/header-actions";
import { Welcome } from "@/components/welcome";
import { barsNeedMaterial } from "@/lib/bar-material";
import { useConnection, useRefreshAllComputers } from "@/lib/client";
import { useComputers } from "@/lib/computers";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { useNavChrome } from "@/lib/use-nav-chrome";
import { colors } from "@/theme/colors";
import { listLayout } from "@/theme/type";

export function ComputerScreen() {
  useColorScheme();
  const { t, pick } = useLocale();
  const { computer, link } = useConnection();
  const focused = useIsFocused();
  const [pending, setPending] = useState<{ key: string; action: ComputerAction } | null>(null);

  // Screen, ports and host settings read the active connection on mount.
  // Wait for the provider to switch, even when the destination is already pooled.
  useEffect(() => {
    if (!pending) return;
    const superseded = computer.key !== pending.key && useComputers.getState().saved.selected !== pending.key;
    if (!focused || superseded) {
      setPending(null);
      return;
    }
    if (pending.key !== computer.key) return;
    setPending(null);
    if (pending.action === "reconnect") link.reconnectNow(true);
    else if (pending.action === "/new") router.push({ pathname: "/new", params: { computerKey: pending.key } });
    else router.push(pending.action);
  }, [pending, computer.key, link, focused]);
  const chrome = useNavChrome();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useRefreshAllComputers();
  const addLabel = pick({ zh: "添加电脑", en: "Add computer", ja: "PC を追加" });
  const pairLabel = pick({ zh: "扫码或输入配对码", en: "Scan or enter pairing code", ja: "スキャンまたはコードでペアリング" });
  const lanLabel = t("connection.lanDirect");
  const addIcon = { sf: "plus", md: "add" } as const;
  return (
    <>
      <Stack.Screen options={{ title: "", headerShown: !chrome.inlineControls, headerTransparent: true, headerLargeTitleEnabled: false }} />
      {!chrome.inlineControls ? (
        <HeaderActions actions={[{
          kind: "menu", key: "add-computer", label: addLabel, icon: addIcon,
          items: [
            { title: pairLabel, icon: { sf: "qrcode.viewfinder", md: "qr_code_scanner" }, onPress: () => router.push("/pair") },
            { title: lanLabel, icon: { sf: "wifi", md: "wifi" }, onPress: () => router.push("/connect") },
          ],
        }]} />
      ) : null}
      <ScrollView
        contentInsetAdjustmentBehavior={chrome.inlineControls ? "never" : "automatic"}
        stickyHeaderIndices={[0]}
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{
          // One column for the heading and the rows: the row's actions end under the heading's, at any width.
          width: "100%", maxWidth: 760, alignSelf: "center", paddingHorizontal: listLayout.inset,
          paddingBottom: (chrome.inlineControls ? chrome.bottomInset : 0) + 24,
        }}
        refreshControl={<RefreshControl refreshing={refreshing} progressViewOffset={chrome.inlineTopPadding}
          onRefresh={async () => {
            setRefreshing(true);
            try { await refresh(); } finally { setRefreshing(false); }
          }} />}
      >
        <View style={{ backgroundColor: colors.background, paddingTop: chrome.inlineControls ? chrome.inlineTopPadding : 16 }}>
        <TabHeading title={t("nav.computers")}>
          {!chrome.padRail ? <TabAction label={t("nav.settings")} icon={{ sf: "gearshape", md: "settings" }} onPress={() => router.push("/account")} /> : null}
          {chrome.inlineControls ? (
            <AppMenu title={addLabel} onOpenMenu={haptics.selection}
              actions={[
                { id: "pair", title: pairLabel, image: "qrcode.viewfinder" },
                { id: "lan", title: lanLabel, image: "wifi" },
              ]}
              onPressAction={({ nativeEvent }) => router.push(nativeEvent.event === "pair" ? "/pair" : "/connect")}>
              <View accessible accessibilityRole="button" accessibilityLabel={addLabel}>
                <TabActionIcon icon={addIcon} />
              </View>
            </AppMenu>
          ) : null}
        </TabHeading>
        </View>
        <View>
        <ComputerList
          emptyState={<Welcome />}
          onAction={(key, action) => {
            if (key !== computer.key) useComputers.getState().select(key);
            setPending({ key, action });
          }}
          onSelect={(key) => {
            setPending(null);
            if (key === computer.key) router.push("/computer-details");
            else useComputers.getState().select(key);
          }}
        />
        </View>
      </ScrollView>
      {Platform.OS === "ios" && !chrome.padTabs && barsNeedMaterial() ? <StatusBarFade /> : null}
    </>
  );
}
