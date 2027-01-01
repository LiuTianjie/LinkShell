import type { PortInfo } from "@linkshell/wire";
import { router, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { useConnectionStatus } from "@/lib/client";
import { LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { openPreview, PortRow } from "@/components/port-row";
import { positionOf } from "@/components/session-row";
import { useLocale } from "@/lib/locale";
import { usePorts } from "@/lib/ports";
import { SheetHeader } from "@/components/sheet-header";
import { sheetBottom } from "@/lib/sheet-bottom";
import { colors } from "@/theme/colors";
import { mono, type } from "@/theme/type";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={{ gap: 7 }}>
      <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600", paddingHorizontal: 4 }]}>{title}</Text>
      <View>{children}</View>
    </View>
  );
}

/** The computer's servers to preview; `cwd` (from a session) puts that project's first. */
export function PortsScreen() {
  const { cwd } = useLocalSearchParams<{ cwd?: string }>();
  const { pick } = useLocale();
  return (
    <View>
      <SheetHeader title={pick({ zh: "预览", en: "Preview", ja: "プレビュー" })} />
      <View style={{ overflow: "hidden" }}>
        <PreviewPicker cwd={cwd} />
      </View>
    </View>
  );
}

export function PreviewPicker({ cwd, onOpen, active = true }: { cwd?: string; onOpen?: (port: number) => void; active?: boolean }) {
  const insets = usePageInsets();
  const { pick } = useLocale();
  const status = useConnectionStatus();
  const { ports, error } = usePorts(active);
  const [typed, setTyped] = useState("");
  const typedPort = Number(typed);
  const validPort = Number.isInteger(typedPort) && typedPort > 0 && typedPort < 65536;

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
      style={onOpen ? { flex: 1 } : { flexGrow: 0 }}
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: onOpen ? insets.bottom + 16 : sheetBottom(insets.bottom), gap: 16 }}
    >
      {status === "locked" ? (
        <LockedComputer />
      ) : unreachable(status) || status === "idle" ? (
        <WaitingForComputer what={pick({ zh: "网页服务", en: "web servers", ja: "Web サーバー" })} />
      ) : ports === null ? (
        error ? (
          <Text style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>{error}</Text>
        ) : (
          <ActivityIndicator color={colors.secondaryLabel} />
        )
      ) : web.length ? (
        <Section title={pick({ zh: "网页服务", en: "Web servers", ja: "Web サーバー" })}>
          {web.map((entry, index) => (
            <PortRow key={entry.port} entry={entry} position={positionOf(index, web.length)} onPress={onOpen ? () => onOpen(entry.port) : undefined} />
          ))}
        </Section>
      ) : (
        <View style={{ alignItems: "center", gap: 6, paddingVertical: 12 }}>
          <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{pick({ zh: "没有发现正在运行的网页", en: "No running web pages found", ja: "実行中の Web ページはありません" })}</Text>
          <Text style={[type.footnote, { color: colors.tertiaryLabel, textAlign: "center" }]}>
            {pick({ zh: "在电脑上运行 npm run dev 之类的命令，就会出现在这里", en: "Run a command like npm run dev on your computer and it shows up here", ja: "コンピュータで npm run dev などを実行すると、ここに表示されます" })}
          </Text>
        </View>
      )}

      <Section title={pick({ zh: "输入端口", en: "Enter a port", ja: "ポートを入力" })}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingLeft: 16,
            paddingRight: 6,
            minHeight: 52,
            paddingVertical: 4,
            flexWrap: "wrap",
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.fillStrong,
          }}
        >
          <Text style={{ flexShrink: 1, fontFamily: mono, fontSize: 16, color: colors.secondaryLabel }}>localhost:</Text>
          <TextInput
            accessibilityLabel={pick({ zh: "端口号", en: "Port number", ja: "ポート番号" })}
            value={typed}
            onChangeText={(text) => setTyped(text.replace(/\D/g, "").slice(0, 5))}
            placeholder="3000"
            placeholderTextColor={colors.placeholder as string}
            keyboardType="number-pad"
            returnKeyType="go"
            onSubmitEditing={open}
            style={{ flex: 1, minWidth: 72, minHeight: 44, fontFamily: mono, fontSize: 16, color: colors.label, paddingVertical: 10 }}
          />
          <Pressable
            onPress={open}
            disabled={!valid}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "打开", en: "Open", ja: "開く" })}
            style={{
              minHeight: 44,
              paddingVertical: 10,
              paddingHorizontal: 16,
              borderRadius: 22,
              backgroundColor: colors.accentFill,
              alignItems: "center",
              justifyContent: "center",
              opacity: valid ? 1 : 0.4,
            }}
          >
            <Text style={[type.subhead, { color: colors.onAccent, fontWeight: "600" }]}>{pick({ zh: "打开", en: "Open", ja: "開く" })}</Text>
          </Pressable>
        </View>
        {typed.length > 0 && !validPort ? (
          <Text style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>
            {pick({ zh: "端口号应在 1 到 65535 之间", en: "Enter a port from 1 to 65535", ja: "1〜65535 のポート番号を入力してください" })}
          </Text>
        ) : null}
      </Section>
    </KeyboardAwareScrollView>
  );
}
