import { memo, useMemo, useState } from "react";
import { Pressable, View, useColorScheme, useWindowDimensions } from "react-native";
import { WebView } from "react-native-webview";
import { canReplayWidget, loadTranscriptWidget, WIDGET_FAILED, widgetCopy, widgetHeight, widgetName, type TranscriptWidget } from "@linkshell/client-core";
import { Text } from "@/components/fixed-text";
import { useOptionalConnection } from "@/lib/client";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { type, radius } from "@/theme/type";
import { useTimelineSession } from "./context";

export const TranscriptWidgetView = memo(function TranscriptWidgetView({ widget }: { widget: TranscriptWidget }) {
  const link = useOptionalConnection()?.link;
  const sessionId = useTimelineSession();
  const { locale } = useLocale();
  const copy = widgetCopy[locale];
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  const { height } = useWindowDimensions();
  const [page, setPage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [large, setLarge] = useState(false);
  const [contentHeight, setContentHeight] = useState<number>();
  const source = useMemo(() => page ? { html: page, baseUrl: "about:blank" } : undefined, [page]);
  if (!canReplayWidget(widget)) return <Text style={[type.caption, { color: colors.secondaryLabel }]}>{copy.incomplete}</Text>;
  const fail = () => {
    setPage(undefined);
    setContentHeight(undefined);
    setLarge(false);
    setFailed(true);
  };
  const toggle = async () => {
    if (page) {
      setPage(undefined);
      setContentHeight(undefined);
      setLarge(false);
      return;
    }
    if (!sessionId || !link) return;
    setFailed(false);
    setBusy(true);
    try {
      setPage(await loadTranscriptWidget(link, sessionId, widget, locale, theme, "mobile"));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const title = widget.type === "mcp" ? copy.snapshot : copy.view;
  return (
    <View style={{ borderColor: colors.separator, borderWidth: 1, borderRadius: radius.control, overflow: "hidden" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10 }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: !!page }} disabled={!sessionId || !link || busy}
          style={{ paddingVertical: 12 }} onPress={() => void toggle()}>
          <Text style={[type.subhead, { color: colors.accent, fontWeight: "500" }]}>{busy ? copy.loading : page ? copy.close : failed ? copy.retry : title}</Text>
        </Pressable>
        <Text numberOfLines={2} style={[type.caption, { color: colors.secondaryLabel, flex: 1 }]}>{failed || !sessionId || !link ? copy.failed : widgetName(widget)}</Text>
        {page ? <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setLarge(value => !value)}>
          <Text style={[type.subhead, { color: colors.accent }]}>{large ? copy.shrink : copy.expand}</Text>
        </Pressable> : null}
      </View>
      {(failed || !sessionId || !link) && widget.type === "visualization" ? (
        <Text selectable style={[type.caption, { color: colors.secondaryLabel, padding: 10 }]}>{widget.file}</Text>
      ) : null}
      {source ? <>
        <View style={{ height: large ? height * 0.75 : Math.min(contentHeight ?? 96, 360, height * 0.55) }}>
          <WebView source={source} originWhitelist={["*"]} incognito allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
            javaScriptCanOpenWindowsAutomatically={false} nestedScrollEnabled
            onShouldStartLoadWithRequest={({ url }) => url === "about:blank" || url === "about:srcdoc"}
            onMessage={({ nativeEvent }) => {
              if (nativeEvent.data === WIDGET_FAILED) return fail();
              const next = widgetHeight(nativeEvent.data);
              if (next) setContentHeight(next);
            }}
            onError={fail} onContentProcessDidTerminate={fail} onRenderProcessGone={fail} />
        </View>
        <Text style={[type.caption, { color: colors.secondaryLabel, padding: 8 }]}>{copy.local}</Text>
      </> : null}
    </View>
  );
});
