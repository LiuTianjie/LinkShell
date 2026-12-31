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
    <View style={{ gap: children ? 6 : 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {children ? <View style={{ flex: 1 }}>{children}</View> : null}
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
          accessibilityLabel={`${action} · ${label}`} onPress={() => setExpanded(open ? undefined : source)}
          style={({ pressed }) => ({
            minHeight: 44, width: children ? 44 : "100%", flexDirection: "row", alignItems: "center", gap: 8,
            justifyContent: children ? "center" : "flex-start", opacity: pressed ? 0.55 : 1,
          })}>
          <Icon sf={open ? "chevron.up" : "eye"} md={open ? "expand_less" : "visibility"}
            size={17} color={colors.secondaryLabel} />
          {!children ? <Text numberOfLines={2} style={[type.subhead, { flex: 1, color: colors.label }]}>{label}</Text> : null}
        </Pressable>
      </View>
      {preview?.html ? (
        <View style={{ height: 112, borderRadius: radius.chip, overflow: "hidden" }}>
          <WebView source={{ html: preview.html, baseUrl: "about:blank" }} originWhitelist={["*"]}
            style={{ backgroundColor: "transparent" }} containerStyle={{ backgroundColor: "transparent" }}
            javaScriptEnabled={false} domStorageEnabled={false} allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
            nestedScrollEnabled onShouldStartLoadWithRequest={({ url }) => url === "about:blank"} />
        </View>
      ) : preview ? (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 216, backgroundColor: colors.fill, borderRadius: radius.chip }} contentContainerStyle={{ padding: 10 }}>
          <ScrollView horizontal>
            <Text selectable style={[type.footnote, { fontFamily: mono, color: colors.label }]}>{preview.text}</Text>
          </ScrollView>
        </ScrollView>
      ) : null}
    </View>
  );
}
