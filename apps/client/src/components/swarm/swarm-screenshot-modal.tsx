import type { SwarmScreenshot } from "@linkshell/wire";
import { Image } from "expo-image";
import { useEffect } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import type { LoadedSwarmScreenshot } from "@/lib/use-swarm";
import { radius, type } from "@/theme/type";

export function SwarmScreenshotModal({
  screenshots,
  activeIndex,
  loaded,
  loadingPaths,
  failedPaths,
  onRequestLoad,
  onSelectIndex,
  onClose,
}: {
  screenshots: readonly SwarmScreenshot[];
  activeIndex: number | null;
  loaded: Readonly<Record<string, LoadedSwarmScreenshot>>;
  loadingPaths: ReadonlySet<string>;
  failedPaths: ReadonlySet<string>;
  onRequestLoad: (path: string) => void;
  onSelectIndex: (index: number) => void;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { pick, t } = useLocale();
  const visible = activeIndex !== null && activeIndex >= 0 && activeIndex < screenshots.length;
  const current = visible ? screenshots[activeIndex]! : undefined;
  const image = current ? loaded[current.path] : undefined;
  const loading = current ? loadingPaths.has(current.path) : false;
  const failed = current ? failedPaths.has(current.path) : false;

  useEffect(() => {
    if (current && !image && !loading && !failed) {
      onRequestLoad(current.path);
    }
  }, [current, image, loading, failed, onRequestLoad]);

  if (!visible || !current) return null;

  const canPrev = activeIndex > 0;
  const canNext = activeIndex < screenshots.length - 1;

  return (
    <Modal
      visible
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="fade"
      supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
      onRequestClose={onClose}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(12,12,12,0.96)",
          paddingTop: insets.top + 8,
          paddingBottom: Math.max(16, insets.bottom + 8),
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, paddingBottom: 10 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={[type.subhead, { color: "#ffffff", fontWeight: "600" }]}>
              @{current.agent} · #{current.seq}
            </Text>
            <Text numberOfLines={1} style={[type.caption, { color: "rgba(255,255,255,0.68)", fontVariant: ["tabular-nums"] }]}>
              {activeIndex + 1} / {screenshots.length}
              {current.time ? ` · ${current.time}` : ""}
            </Text>
          </View>
          <Pressable
            onPress={() => {
              haptics.selection();
              onClose();
            }}
            accessibilityRole="button"
            accessibilityLabel={t("common.close")}
            hitSlop={8}
            style={({ pressed }) => ({
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor: "rgba(255,255,255,0.14)",
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon sf="xmark" md="close" size={16} color="#ffffff" weight="semibold" />
          </Pressable>
        </View>

        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 12 }}>
          {image ? (
            <Image
              source={{ uri: image.dataUrl }}
              style={{ width: "100%", height: "100%" }}
              contentFit="contain"
              accessibilityLabel={current.caption || current.path}
            />
          ) : loading ? (
            <View style={{ alignItems: "center", gap: 10 }}>
              <ActivityIndicator color="#ffffff" />
              <Text style={[type.footnote, { color: "rgba(255,255,255,0.72)" }]}>{t("common.loading")}</Text>
            </View>
          ) : (
            <View style={{ alignItems: "center", gap: 12, paddingHorizontal: 24 }}>
              <Icon sf="photo" md="broken_image" size={32} color="rgba(255,255,255,0.55)" />
              <Text style={[type.footnote, { color: "rgba(255,255,255,0.75)", textAlign: "center" }]}>
                {pick({ zh: "未能加载这张截图", en: "Couldn't load this screenshot", ja: "スクリーンショットを読み込めませんでした" })}
              </Text>
              <Pressable
                onPress={() => onRequestLoad(current.path)}
                accessibilityRole="button"
                style={({ pressed }) => ({
                  paddingHorizontal: 16,
                  paddingVertical: 8,
                  borderRadius: radius.control,
                  backgroundColor: "rgba(255,255,255,0.16)",
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                <Text style={[type.footnote, { color: "#ffffff", fontWeight: "600" }]}>{t("common.retry")}</Text>
              </Pressable>
            </View>
          )}
        </View>

        <View style={{ paddingHorizontal: 16, paddingTop: 12, gap: 10 }}>
          {current.caption ? (
            <ScrollView style={{ maxHeight: 72 }} showsVerticalScrollIndicator={false}>
              <Text style={[type.footnote, { color: "rgba(255,255,255,0.9)" }]}>{current.caption}</Text>
            </ScrollView>
          ) : null}

          {screenshots.length > 1 ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <Pressable
                disabled={!canPrev}
                onPress={() => {
                  haptics.selection();
                  onSelectIndex(activeIndex - 1);
                }}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "上一张截图", en: "Previous screenshot", ja: "前のスクリーンショット" })}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  minHeight: 38,
                  paddingHorizontal: 14,
                  borderRadius: 19,
                  backgroundColor: "rgba(255,255,255,0.14)",
                  opacity: !canPrev ? 0.35 : pressed ? 0.6 : 1,
                })}
              >
                <Icon sf="chevron.left" md="chevron_left" size={14} color="#ffffff" weight="semibold" />
                <Text style={[type.footnote, { color: "#ffffff", fontWeight: "600" }]}>
                  {pick({ zh: "上一张", en: "Prev", ja: "前へ" })}
                </Text>
              </Pressable>
              <Text style={[type.caption, { color: "rgba(255,255,255,0.68)", fontVariant: ["tabular-nums"] }]}>
                #{current.seq}
              </Text>
              <Pressable
                disabled={!canNext}
                onPress={() => {
                  haptics.selection();
                  onSelectIndex(activeIndex + 1);
                }}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "下一张截图", en: "Next screenshot", ja: "次のスクリーンショット" })}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  minHeight: 38,
                  paddingHorizontal: 14,
                  borderRadius: 19,
                  backgroundColor: "rgba(255,255,255,0.14)",
                  opacity: !canNext ? 0.35 : pressed ? 0.6 : 1,
                })}
              >
                <Text style={[type.footnote, { color: "#ffffff", fontWeight: "600" }]}>
                  {pick({ zh: "下一张", en: "Next", ja: "次へ" })}
                </Text>
                <Icon sf="chevron.right" md="chevron_right" size={14} color="#ffffff" weight="semibold" />
              </Pressable>
            </View>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}
