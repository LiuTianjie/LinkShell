import { memo, useMemo, useState } from "react";
import { ActivityIndicator, Modal, Pressable, StyleSheet, View, useColorScheme, useWindowDimensions } from "react-native";
import { WebView } from "react-native-webview";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { canReplayWidget, loadTranscriptWidget, WIDGET_FAILED, widgetCopy, widgetHeight, widgetName, type TranscriptPage, type TranscriptWidget } from "@linkshell/client-core";
import { Icon } from "@/components/icon";
import { Text } from "@/components/fixed-text";
import { useOptionalConnection } from "@/lib/client";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { type, radius } from "@/theme/type";
import { useTimelineSession } from "./context";

function ResultPage({ page, fullscreen, fail, onHeight }: {
  page: TranscriptPage;
  fullscreen: boolean;
  fail: () => void;
  onHeight?: (height: number) => void;
}) {
  const source = useMemo(() => ({
    html: page.html(fullscreen ? "fullscreen" : "inline"),
    baseUrl: "about:blank",
  }), [page, fullscreen]);
  return (
    <WebView source={source} style={{ backgroundColor: colors.plain }} originWhitelist={["*"]} incognito allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
      javaScriptCanOpenWindowsAutomatically={false} nestedScrollEnabled
      onShouldStartLoadWithRequest={({ url }) => url === "about:blank" || url === "about:srcdoc"}
      onMessage={({ nativeEvent }) => {
        if (nativeEvent.data === WIDGET_FAILED) return fail();
        const next = widgetHeight(nativeEvent.data);
        if (next) onHeight?.(next);
      }}
      onError={fail} onContentProcessDidTerminate={fail} onRenderProcessGone={fail} />
  );
}

function LocalNotice({ children }: { children: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 8 }}>
      <Icon sf="lock" md="lock" size={12} color={colors.secondaryLabel} />
      <Text style={[type.caption, { color: colors.secondaryLabel, flexShrink: 1 }]}>{children}</Text>
    </View>
  );
}

export const TranscriptWidgetView = memo(function TranscriptWidgetView({ widget }: { widget: TranscriptWidget }) {
  const link = useOptionalConnection()?.link;
  const sessionId = useTimelineSession();
  const { locale } = useLocale();
  const copy = widgetCopy[locale];
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  const { height } = useWindowDimensions();
  const [page, setPage] = useState<TranscriptPage>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [large, setLarge] = useState(false);
  const [contentHeight, setContentHeight] = useState<number>();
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
  const action = busy ? copy.loading : page ? copy.close : failed ? copy.retry : title;
  const name = widgetName(widget);
  const unavailable = !sessionId || !link;
  return (
    <View style={{ borderColor: colors.separator, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, borderCurve: "continuous", overflow: "hidden" }}>
      <View style={{ flexDirection: "row", alignItems: "center", borderBottomWidth: page ? StyleSheet.hairlineWidth : 0, borderColor: colors.separator }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${action} · ${name}`} accessibilityHint={page ? copy.local : undefined}
          accessibilityState={{ expanded: !!page, busy, disabled: unavailable || busy }} disabled={unavailable || busy}
          style={({ pressed }) => ({
            flex: 1, flexDirection: "row", gap: 7, alignItems: "center",
            minHeight: 44, paddingStart: 14, paddingEnd: 8, opacity: pressed ? 0.55 : 1,
          })} onPress={() => void toggle()}>
          {busy ? <ActivityIndicator size="small" color={colors.secondaryLabel} /> :
            <Icon sf={widget.type === "mcp" ? "puzzlepiece.extension" : "chevron.left.forwardslash.chevron.right"}
              md={widget.type === "mcp" ? "extension" : "code"} size={17} color={colors.secondaryLabel} />}
          <Text numberOfLines={1} style={[type.subhead, { fontWeight: "500", color: colors.label, flexShrink: 1 }]}>{name}</Text>
          {failed || busy ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{action}</Text> :
            <Icon sf={page ? "chevron.up" : "chevron.down"} md={page ? "expand_less" : "expand_more"} size={12} color={colors.quaternaryLabel} weight="semibold" />}
        </Pressable>
        {page ? <Text numberOfLines={1} style={[type.caption, { color: colors.label, opacity: 0.65 }]}>{copy.localLabel}</Text> : null}
        {page ? <Pressable accessibilityRole="button" accessibilityLabel={copy.fullscreen} onPress={() => setLarge(true)}
          style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.55 : 1 })}>
          <Icon sf="arrow.up.left.and.arrow.down.right" md="fullscreen" size={16} color={colors.secondaryLabel} />
        </Pressable> : null}
      </View>
      {failed || unavailable ? <Text style={[type.footnote, { color: colors.secondaryLabel, padding: 10 }]}>{copy.failed}</Text> : null}
      {(failed || unavailable) && widget.type === "visualization" ? (
        <Text selectable style={[type.caption, { color: colors.secondaryLabel, padding: 10 }]}>{widget.file}</Text>
      ) : null}
      {page ? <>
        <View style={{ height: Math.min(contentHeight ?? 96, 360, height * 0.55) }}>
          <ResultPage page={page} fullscreen={false} fail={fail} onHeight={setContentHeight} />
        </View>
        {large ? (
          <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={() => setLarge(false)}
            supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]}>
            <SafeAreaProvider style={{ backgroundColor: colors.plain }}>
              <SafeAreaView style={{ flex: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16, gap: 12 }}>
                  <Pressable accessibilityRole="button" hitSlop={8} style={{ minHeight: 44, justifyContent: "center" }}
                    onPress={() => setLarge(false)}>
                    <Text style={[type.subhead, { color: colors.accent }]}>{copy.back}</Text>
                  </Pressable>
                  <Text numberOfLines={1} style={[type.subhead, { flex: 1, color: colors.label }]}>{name}</Text>
                </View>
                <ResultPage page={page} fullscreen fail={fail} />
                <LocalNotice>{copy.local}</LocalNotice>
              </SafeAreaView>
            </SafeAreaProvider>
          </Modal>
        ) : null}
      </> : null}
    </View>
  );
});
