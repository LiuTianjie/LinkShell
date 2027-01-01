import { router, Stack } from "expo-router";
import { useState } from "react";
import { Platform, Pressable, RefreshControl, ScrollView, useColorScheme, View } from "react-native";
import { AppMenu } from "@/components/app-menu";
import { ComputerList } from "@/components/computer-list";
import { formatConnectionDetail } from "@/components/connection-banner";
import { Text } from "@/components/fixed-text";
import { Icon, type IconProps } from "@/components/icon";
import { StatusBarFade, TabAction, TabActionIcon, TabHeading } from "@/components/page-header";
import { Welcome } from "@/components/welcome";
import { barsNeedMaterial } from "@/lib/bar-material";
import { useClient, useConnection, useRefreshAllComputers } from "@/lib/client";
import { useComputers } from "@/lib/computers";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { useNavChrome } from "@/lib/use-nav-chrome";
import { colors } from "@/theme/colors";
import { listLayout, type } from "@/theme/type";

function Shortcut({ icon, label, onPress, disabled = false }: {
  icon: Pick<IconProps, "sf" | "md">;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const color = disabled ? colors.secondaryLabel : colors.accent;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
      onPress={() => { haptics.selection(); onPress(); }}
      style={({ pressed }) => ({ flex: 1, minHeight: 52, gap: 5, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}>
      <Icon {...icon} color={color} size={18} />
      <Text numberOfLines={2} style={[type.caption, { textAlign: "center", color, fontWeight: "500" }]}>{label}</Text>
    </Pressable>
  );
}

// Mount only under the active connection. A row selection must finish switching
// the provider before an action can open a screen or session on that computer.
function CurrentActions() {
  const { link } = useConnection();
  const { t, pick, locale } = useLocale();
  const status = useClient((s) => s.status);
  const detail = useClient((s) => s.statusDetail);
  const error = status !== "online" && status !== "locked" ? formatConnectionDetail(detail, locale) : undefined;
  return (
    <View style={{ paddingBottom: 12 }}>
      {error && error !== t("connection.offline") ? (
        <Text style={[type.footnote, { color: colors.secondaryLabel, paddingBottom: 8 }]}>{error}</Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {status === "online" ? (
          <>
            <Shortcut icon={{ sf: "display", md: "desktop_windows" }} label={t("nav.screen")} onPress={() => router.push("/screen")} />
            <Shortcut icon={{ sf: "plus", md: "add" }} label={pick({ zh: "新会话", en: "New session", ja: "新規セッション" })} onPress={() => router.push("/new")} />
            <Shortcut icon={{ sf: "globe", md: "language" }} label={t("nav.ports")} onPress={() => router.push("/ports")} />
          </>
        ) : (
          <>
            {status === "locked" ? (
              <Shortcut icon={{ sf: "lock.open", md: "lock_open" }} label={pick({ zh: "解锁", en: "Unlock", ja: "ロック解除" })} onPress={() => router.push("/unlock")} />
            ) : (
              <Shortcut icon={{ sf: "arrow.clockwise", md: "refresh" }} label={status === "reconnecting" ? t("common.retry") : t("connection.reconnect")} disabled={status === "connecting"} onPress={() => link.reconnectNow(true)} />
            )}
            <Shortcut icon={{ sf: "network", md: "lan" }} label={pick({ zh: "连接设置", en: "Connection", ja: "接続設定" })} onPress={() => router.push("/connect")} />
          </>
        )}
        <Shortcut icon={{ sf: "info.circle", md: "info" }} label={pick({ zh: "主机详情", en: "Details", ja: "詳細" })} onPress={() => router.push("/computer-details")} />
      </View>
    </View>
  );
}

export function ComputerScreen() {
  useColorScheme();
  const { t, pick } = useLocale();
  const { computer } = useConnection();
  const chrome = useNavChrome();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useRefreshAllComputers();
  const addLabel = pick({ zh: "添加电脑", en: "Add computer", ja: "PC を追加" });
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{
          width: "100%", maxWidth: 720, alignSelf: "center", paddingHorizontal: listLayout.inset,
          paddingTop: chrome.inlineTopPadding, paddingBottom: chrome.bottomInset + 24,
        }}
        refreshControl={<RefreshControl refreshing={refreshing} progressViewOffset={chrome.inlineTopPadding}
          onRefresh={async () => {
            setRefreshing(true);
            try { await refresh(); } finally { setRefreshing(false); }
          }} />}
      >
        <TabHeading title={t("nav.computers")}>
          {!chrome.padRail ? <TabAction label={t("nav.settings")} icon={{ sf: "gearshape", md: "settings" }} onPress={() => router.push("/account")} /> : null}
          <AppMenu title={addLabel} onOpenMenu={haptics.selection}
            actions={[
              { id: "pair", title: pick({ zh: "扫码或输入配对码", en: "Scan or enter pairing code", ja: "スキャンまたはコードでペアリング" }), image: "qrcode.viewfinder" },
              { id: "lan", title: t("connection.lanDirect"), image: "wifi" },
            ]}
            onPressAction={({ nativeEvent }) => router.push(nativeEvent.event === "pair" ? "/pair" : "/connect")}>
            <View accessible accessibilityRole="button" accessibilityLabel={addLabel} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
              <TabActionIcon primary icon={{ sf: "plus", md: "add" }} />
            </View>
          </AppMenu>
        </TabHeading>
        <ComputerList
          emptyState={<Welcome />}
          currentActions={<CurrentActions />}
          onSelect={(key) => {
            if (key === computer.key) router.push("/computer-details");
            else useComputers.getState().select(key);
          }}
        />
      </ScrollView>
      {Platform.OS === "ios" && !chrome.padTabs && barsNeedMaterial() ? <StatusBarFade /> : null}
    </>
  );
}
