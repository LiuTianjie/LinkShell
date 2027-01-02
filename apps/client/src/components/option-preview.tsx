import { questionPreview, transcriptCopy } from "@linkshell/client-core";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, useColorScheme, View } from "react-native";
import { WebView } from "react-native-webview";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { Icon } from "./icon";
import { Text } from "./fixed-text";

/** Separate press target from the answer. Mount an inert page only on demand. */
export function OptionPreview({ source, label, children }: { source: string; label: string; children?: ReactNode }) {
  const { locale } = useLocale();
  const copy = transcriptCopy(locale);
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  const [expanded, setExpanded] = useState<string>();
  const open = expanded === source;
  const preview = useMemo(() => open ? questionPreview(source, theme) : undefined, [source, theme, open]);
  const action = open ? copy.closePreview : copy.preview;
  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {children ? <View style={{ flex: 1 }}>{children}</View> : null}
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
          accessibilityLabel={`${action} · ${label}`} onPress={() => setExpanded(open ? undefined : source)}
          style={({ pressed }) => ({
            minHeight: 44, width: children ? 44 : "100%", flexDirection: "row", alignItems: "center", gap: 8,
            justifyContent: children ? "center" : "flex-start", opacity: pressed ? 0.55 : 1,
          })}>
          {!children ? <Text numberOfLines={2} style={[type.subhead, { flex: 1, color: colors.label, fontWeight: "500" }]}>{label}</Text> : null}
          <Icon sf={open ? "chevron.up" : "eye"} md={open ? "expand_less" : "visibility"}
            size={open ? 14 : 17} color={colors.secondaryLabel} />
        </Pressable>
      </View>
      {preview?.html ? (
        <View style={{ marginStart: children ? 28 : 0, height: 100, borderRadius: radius.chip, overflow: "hidden" }}>
          <WebView source={{ html: preview.html, baseUrl: "about:blank" }} originWhitelist={["*"]}
            style={{ backgroundColor: "transparent" }} containerStyle={{ backgroundColor: "transparent" }}
            javaScriptEnabled={false} domStorageEnabled={false} allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
            nestedScrollEnabled onShouldStartLoadWithRequest={({ url }) => url === "about:blank"} />
        </View>
      ) : preview ? (
        <ScrollView nestedScrollEnabled style={{ marginStart: children ? 28 : 0, maxHeight: 216, borderStartWidth: 2, borderColor: colors.separator }}
          contentContainerStyle={{ paddingVertical: 6, paddingHorizontal: 12 }}>
          <ScrollView horizontal contentContainerStyle={{ flexGrow: 1, minWidth: "100%" }}>
            <View style={{ flexGrow: 1, minWidth: "100%" }}>
              <Text selectable style={[type.footnote, { fontFamily: mono, color: colors.label, flexShrink: 0 }]}>{preview.text}</Text>
            </View>
          </ScrollView>
        </ScrollView>
      ) : null}
    </View>
  );
}
