import { questionPreview, transcriptCopy } from "@linkshell/client-core";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, useColorScheme, View } from "react-native";
import { WebView } from "react-native-webview";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { mono, type } from "@/theme/type";
import { Text } from "./fixed-text";

/** Separate press target from the answer. Mount an inert page only on demand. */
export function OptionPreview({ source, label }: { source: string; label: string }) {
  const { locale } = useLocale();
  const copy = transcriptCopy(locale);
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  const [expanded, setExpanded] = useState<string>();
  const open = expanded === source;
  const preview = useMemo(() => open ? questionPreview(source, theme) : undefined, [source, theme, open]);
  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        onPress={() => setExpanded(open ? undefined : source)}
        style={({ pressed }) => ({ minHeight: 44, justifyContent: "center", opacity: pressed ? 0.6 : 1 })}>
        <Text style={[type.footnote, { color: colors.accent }]}>{open ? copy.closePreview : copy.preview} · {label}</Text>
      </Pressable>
      {preview?.html ? (
        <View style={{ height: 216 }}>
          <WebView source={{ html: preview.html, baseUrl: "about:blank" }} originWhitelist={["*"]}
            javaScriptEnabled={false} domStorageEnabled={false} allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
            nestedScrollEnabled onShouldStartLoadWithRequest={({ url }) => url === "about:blank"} />
        </View>
      ) : preview ? (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 216 }}>
          <ScrollView horizontal>
            <Text selectable style={[type.footnote, { fontFamily: mono, color: colors.label }]}>{preview.text}</Text>
          </ScrollView>
        </ScrollView>
      ) : null}
    </View>
  );
}
