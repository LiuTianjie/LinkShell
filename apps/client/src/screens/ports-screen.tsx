import type { PortInfo } from "@linkshell/wire";
import { router, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { Button } from "@/components/button";
import { useConnectionStatus } from "@/lib/client";
import { EmptyState, LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { openPreview, PortRow } from "@/components/port-row";
import { positionOf } from "@/components/session-row";
import { SettingsSection } from "@/components/settings-list";
import { useLocale } from "@/lib/locale";
import { usePorts } from "@/lib/ports";
import { SheetHeader } from "@/components/sheet-header";
import { sheetBottom } from "@/lib/sheet-bottom";
import { colors } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";

/** The computer's servers to preview; `cwd` (from a session) puts that project's first. */
export function PortsScreen() {
  const { cwd } = useLocalSearchParams<{ cwd?: string }>();
  const { t } = useLocale();
  return (
    <View>
      {/* The name its entries carry ("端口预览"), so the sheet is what was asked for. */}
      <SheetHeader title={t("nav.ports")} />
      <View style={{ overflow: "hidden" }}>
        <PreviewPicker cwd={cwd} />
      </View>
    </View>
  );
}

/** The list of servers and the port field: in the sheet, or (with `onOpen`) in the session's tools pane. */
export function PreviewPicker({ cwd, onOpen, active = true }: { cwd?: string; onOpen?: (port: number) => void; active?: boolean }) {
  const insets = usePageInsets();
  const { pick } = useLocale();
  const status = useConnectionStatus();
  const { ports, error } = usePorts(active);
  const [typed, setTyped] = useState("");
  const typedPort = Number(typed);
  const validPort = Number.isInteger(typedPort) && typedPort > 0 && typedPort < 65536;
  const pane = onOpen !== undefined;

  const valid = status === "online" && validPort;
  const web = useMemo(() => {
    const project = cwd?.replaceAll("\\", "/").replace(/\/$/, "");
    const ours = (entry: PortInfo) => {
      const path = entry.cwd?.replaceAll("\\", "/");
      return project && (path === project || path?.startsWith(`${project}/`)) ? 0 : 1;
    };
    return [...(ports ?? [])].sort((a, b) => ours(a) - ours(b));
  }, [ports, cwd]);

  const open = () => {
    if (!valid) return;
    if (onOpen) return onOpen(typedPort);
    router.back();
    openPreview(typedPort);
  };

  return (
    <KeyboardAwareScrollView
      contentInsetAdjustmentBehavior="never"
      bottomOffset={24}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      style={pane ? { flex: 1 } : { flexGrow: 0 }}
      contentContainerStyle={{
        paddingHorizontal: listLayout.inset,
        // Under the pane's tab bar the first title needs air; the sheet's own header already gives it.
        paddingTop: pane ? 16 : 8,
        paddingBottom: pane ? insets.bottom + 16 : sheetBottom(insets.bottom),
        gap: listLayout.sectionGap,
      }}
    >
      {status === "locked" ? (
        <LockedComputer />
      ) : unreachable(status) || status === "idle" ? (
        <WaitingForComputer what={pick({ zh: "网页服务", en: "web servers", ja: "Web サーバー" })} />
      ) : ports === null ? (
        error ? (
          <Text selectable style={[type.footnote, { color: colors.danger }]}>{error}</Text>
        ) : (
          <LoadingState />
        )
      ) : web.length ? (
        <SettingsSection title={pick({ zh: "网页服务", en: "Web servers", ja: "Web サーバー" })}>
          {web.map((entry, index) => (
            <PortRow key={entry.port} entry={entry} position={positionOf(index, web.length)} onPress={onOpen ? () => onOpen(entry.port) : undefined} />
          ))}
        </SettingsSection>
      ) : (
        <EmptyState
          icon={{ sf: "globe", md: "language" }}
          title={pick({ zh: "没有发现正在运行的网页", en: "No running web pages found", ja: "実行中の Web ページはありません" })}
          message={pick({ zh: "在电脑上运行 npm run dev 之类的命令，就会出现在这里。", en: "Run a command like npm run dev on your computer and it shows up here.", ja: "コンピュータで npm run dev などを実行すると、ここに表示されます。" })}
        />
      )}

      <SettingsSection title={pick({ zh: "输入端口", en: "Enter a port", ja: "ポートを入力" })}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 }}>
          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              minHeight: 44,
              paddingHorizontal: 14,
              borderRadius: radius.control,
              borderCurve: "continuous",
              // A field is one step off its surface: the sheet is grey, the pane white.
              backgroundColor: pane ? colors.fill : colors.sheetCard,
              borderWidth: typed.length > 0 && !validPort ? 1 : 0,
              borderColor: colors.danger,
            }}
          >
            <Text style={[type.callout, { color: colors.secondaryLabel }]}>localhost:</Text>
            <TextInput
              accessibilityLabel={pick({ zh: "端口号", en: "Port number", ja: "ポート番号" })}
              value={typed}
              onChangeText={(text) => setTyped(text.replace(/\D/g, "").slice(0, 5))}
              placeholder="3000"
              placeholderTextColor={colors.placeholder as string}
              keyboardType="number-pad"
              returnKeyType="go"
              onSubmitEditing={open}
              style={[type.callout, { flex: 1, minWidth: 56, minHeight: 44, paddingVertical: 10, color: colors.label, fontVariant: ["tabular-nums"] }]}
            />
          </View>
          {/* The number pad has no return key: this is the only way to go. */}
          <Button title={pick({ zh: "打开", en: "Open", ja: "開く" })} variant="primary" disabled={!valid} onPress={open} />
        </View>
        {typed.length > 0 && !validPort ? (
          <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.danger, marginTop: 6 }]}>
            {pick({ zh: "端口号应在 1 到 65535 之间", en: "Enter a port from 1 to 65535", ja: "1〜65535 のポート番号を入力してください" })}
          </Text>
        ) : null}
      </SettingsSection>
    </KeyboardAwareScrollView>
  );
}
