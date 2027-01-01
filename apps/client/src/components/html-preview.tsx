import { buildHtmlDocument, type FileReadResult, type HtmlDocument } from "@linkshell/client-core";
import { useEffect, useState } from "react";
import { ActivityIndicator, Modal, Pressable, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { useConnection } from "@/lib/client";
import { useLinkBase } from "@/lib/links";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Text } from "./fixed-text";
import { Icon } from "./icon";

export function HtmlPreview({ file, source, cwd }: { file?: FileReadResult; source?: string; cwd?: string }) {
  const { link } = useConnection();
  const { pick } = useLocale();
  const [page, setPage] = useState<HtmlDocument>();
  useEffect(() => {
    const controller = new AbortController();
    setPage(undefined);
    void buildHtmlDocument({ link, file, source, cwd, signal: controller.signal }).then(
      (result) => { if (!controller.signal.aborted) setPage(result); },
      () => { /* The preview was closed while reading its assets. */ },
    );
    return () => controller.abort();
  }, [link, file, source, cwd]);

  if (!page) return <ActivityIndicator style={{ flex: 1 }} color={colors.accent} />;
  const notice = page.incomplete
    ? pick({ zh: "静态预览 · 部分资源未加载", en: "Static preview · Some resources are unavailable", ja: "静的プレビュー · 一部のリソースを読み込めません" })
    : page.scripted
      ? pick({ zh: "静态预览 · 未运行页面脚本", en: "Static preview · Scripts are disabled", ja: "静的プレビュー · スクリプトは無効です" })
      : undefined;
  return (
    <>
      <WebView
        source={{ html: page.html }}
        originWhitelist={["*"]}
        javaScriptEnabled={false}
        domStorageEnabled={false}
        allowFileAccess={false}
        allowUniversalAccessFromFileURLs={false}
        onShouldStartLoadWithRequest={({ url }) => url === "about:blank" || url.startsWith("about:blank#") || url.startsWith("data:text/html")}
        style={{ flex: 1 }}
      />
      {notice && <Text style={[type.caption, { color: colors.secondaryLabel, padding: 8, textAlign: "center" }]}>{notice}</Text>}
    </>
  );
}

export function HtmlPreviewButton({ source }: { source: string }) {
  const [open, setOpen] = useState(false);
  const cwd = useLinkBase();
  const { pick, t } = useLocale();
  const title = pick({ zh: "预览 HTML", en: "Preview HTML", ja: "HTML をプレビュー" });
  return (
    <>
      <Pressable accessibilityRole="button" onPress={() => setOpen(true)} style={{ alignSelf: "flex-start", minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon sf="eye" md="visibility" color={colors.accent} size={17} />
        <Text style={[type.subhead, { color: colors.accent }]}>{title}</Text>
      </Pressable>
      {open && (
        <Modal visible presentationStyle="fullScreen" onRequestClose={() => setOpen(false)}>
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.plain }}>
            <View style={{ paddingHorizontal: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={[type.headline, { color: colors.label }]}>{title}</Text>
              <Pressable accessibilityRole="button" onPress={() => setOpen(false)} style={{ minHeight: 44, justifyContent: "center" }}>
                <Text style={{ color: colors.accent }}>{t("common.close")}</Text>
              </Pressable>
            </View>
            <HtmlPreview source={source} cwd={cwd} />
          </SafeAreaView>
        </Modal>
      )}
    </>
  );
}
