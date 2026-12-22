import type { PortInfo } from "@linkshell/wire";
import { router, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { Icon } from "@/components/icon";
import { openPreview, PortRow } from "@/components/port-row";
import { positionOf } from "@/components/session-row";
import { useLocale } from "@/lib/locale";
import { usePorts } from "@/lib/ports";
import { SheetHeader } from "@/components/sheet-header";
import { sheetBottom } from "@/lib/sheet-bottom";
import { colors } from "@/theme/colors";
import { mono, type, radius } from "@/theme/type";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={{ gap: 7 }}>
      <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600", paddingHorizontal: 16 }]}>{title}</Text>
      <View>{children}</View>
    </View>
  );
}

/** The computer's servers to preview; `cwd` (from a session) puts that project's first. */
export function PortsScreen() {
  const { cwd } = useLocalSearchParams<{ cwd?: string }>();
  const insets = usePageInsets();
  const { pick } = useLocale();
  const { ports, error } = usePorts();
  const [typed, setTyped] = useState("");
  const typedPort = Number(typed);
  const valid = Number.isInteger(typedPort) && typedPort > 0 && typedPort < 65536;

  const web = useMemo(() => {
    const ours = (entry: PortInfo) => (cwd && entry.cwd && (entry.cwd === cwd || entry.cwd.startsWith(`${cwd}/`)) ? 0 : 1);
    return [...(ports ?? [])].sort((a, b) => ours(a) - ours(b));
  }, [ports, cwd]);

  const open = () => {
    if (!valid) return;
    router.back();
    openPreview(typedPort);
  };

  return (
    // No flex anywhere: the sheet fits its contents, and a flexed child has none to fit.
    <View>
      <SheetHeader title={pick({ zh: "预览", en: "Preview", ja: "プレビュー" })} />
      <View style={{ overflow: "hidden" }}>
        <KeyboardAwareScrollView
          contentInsetAdjustmentBehavior="never"
          bottomOffset={24}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          style={{ flexGrow: 0 }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: sheetBottom(insets.bottom), gap: 24 }}
        >
          <Text style={[type.subhead, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>
            {/* Word joiners keep 热更新 on one line. */}
            {pick({
              zh: "电脑上正在运行的网页，经加密通道在手机上打开，热\u2060更\u2060新照常工作。",
              en: "Web pages running on your computer open on your phone through the encrypted channel. Hot reload keeps working.",
              ja: "コンピュータで動いている Web ページを暗号化チャネル経由でスマホで開けます。ホットリロードもそのまま動きます。",
            })}
          </Text>

          {ports === null ? (
            error ? (
              <Text style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>{error}</Text>
            ) : (
              <ActivityIndicator color={colors.secondaryLabel} />
            )
          ) : web.length ? (
            <Section title={pick({ zh: "网页服务", en: "Web servers", ja: "Web サーバー" })}>
              {web.map((entry, index) => (
                <PortRow key={entry.port} entry={entry} position={positionOf(index, web.length)} />
              ))}
            </Section>
          ) : (
            <View style={{ alignItems: "center", gap: 6, paddingVertical: 12 }}>
              <Icon sf="globe" md="language" size={28} color={colors.tertiaryLabel} />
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
                borderRadius: radius.card,
                borderCurve: "continuous",
                backgroundColor: colors.sheetCard,
              }}
            >
              <Text style={{ flexShrink: 1, fontFamily: mono, fontSize: 16, color: colors.secondaryLabel }}>localhost:</Text>
              <TextInput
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
          </Section>

        </KeyboardAwareScrollView>
      </View>
    </View>
  );
}
