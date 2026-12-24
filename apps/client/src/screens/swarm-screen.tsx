import type { SwarmScreenshot } from "@linkshell/wire";
import { Stack, useLocalSearchParams } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useMemo, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { AdaptivePage, usePageInsets } from "@/components/adaptive-page";
import { ConnectionBanner } from "@/components/connection-banner";
import { HeaderActions } from "@/components/header-actions";
import { ScrollableState } from "@/components/scrollable-state";
import { Segmented } from "@/components/segmented";
import { EmptyState, LoadingState, WaitingForComputer } from "@/components/state-views";
import { SwarmBoardTab } from "@/components/swarm/swarm-board";
import { SwarmGraphTab } from "@/components/swarm/swarm-graph";
import { SwarmMembersTab } from "@/components/swarm/swarm-members";
import { SwarmOverviewTab } from "@/components/swarm/swarm-overview";
import { SwarmScreenshotModal } from "@/components/swarm/swarm-screenshot-modal";
import { useClient, useSessionSubscription } from "@/lib/client";
import { useContentWidth } from "@/lib/content-width";
import { useLocale } from "@/lib/locale";
import { useSwarm } from "@/lib/use-swarm";
import { colors } from "@/theme/colors";

type SwarmTab = "overview" | "board" | "members" | "graph";

export function SwarmScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const focused = useIsFocused();
  const insets = usePageInsets();
  const contentWidth = useContentWidth();
  const wide = contentWidth >= 680;
  const { pick, t } = useLocale();
  const online = useClient((state) => state.status === "online");
  useSessionSubscription(id);

  const {
    snapshot,
    loading,
    refreshing,
    error,
    unsupported,
    refresh,
    expandPost,
    expandingSeqs,
    screenshots,
    loadingScreenshots,
    failedScreenshots,
    loadScreenshot,
  } = useSwarm(id, { active: focused });

  const [tab, setTab] = useState<SwarmTab>("overview");
  const [modalGallery, setModalGallery] = useState<{ items: SwarmScreenshot[]; index: number } | null>(null);

  const tabOptions = useMemo(
    () =>
      [
        { value: "overview" as const, label: pick({ zh: "总览", en: "Overview", ja: "概要" }) },
        { value: "board" as const, label: pick({ zh: "讨论板", en: "Board", ja: "ボード" }) },
        { value: "members" as const, label: pick({ zh: "成员", en: "Members", ja: "メンバー" }) },
        { value: "graph" as const, label: pick({ zh: "图谱", en: "Graph", ja: "グラフ" }) },
      ] as const,
    [pick],
  );

  const openScreenshot = useCallback((items: SwarmScreenshot[], index: number) => {
    setModalGallery({ items, index });
  }, []);

  const handleRequestScreenshot = useCallback(
    (path: string) => {
      void loadScreenshot(path);
    },
    [loadScreenshot],
  );

  const handleOpenMembers = useCallback(() => {
    setTab("members");
  }, []);

  const title = snapshot?.title?.trim() || pick({ zh: "Swarm 看板", en: "Swarm Board", ja: "Swarm ボード" });
  const bottomInset = Platform.OS === "ios" ? insets.bottom : Math.max(insets.bottom, 8);

  return (
    <AdaptivePage surface="background">
      <Stack.Screen
        options={{
          title,
          headerShadowVisible: false,
          headerStyle: { backgroundColor: colors.background as string },
        }}
      />
      <HeaderActions
        actions={[
          {
            kind: "button",
            key: "refresh",
            icon: { sf: "arrow.clockwise", md: "refresh" },
            label: t("common.refresh"),
            onPress: () => void refresh(),
          },
        ]}
      />
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <View style={{ paddingHorizontal: 16 }}>
          <ConnectionBanner />
        </View>

        {unsupported ? (
          <ScrollableState>
            <EmptyState
              icon={{ sf: "hexagon", md: "hub" }}
              title={pick({ zh: "电脑端暂不支持 Swarm 看板", en: "Swarm Board not supported on this host", ja: "このホストでは Swarm ボード未対応です" })}
              message={pick({
                zh: "更新电脑上的 LinkShell Host 后即可查看 Antigravity Swarm 实时编队与讨论板。",
                en: "Update LinkShell Host on your computer to view Antigravity Swarm progress and board activity.",
                ja: "PC 側の LinkShell Host を更新すると Swarm ボードを表示できます。",
              })}
            />
          </ScrollableState>
        ) : !snapshot && loading ? (
          <ScrollableState>
            <LoadingState label={t("common.loading")} />
          </ScrollableState>
        ) : !snapshot && !online ? (
          <ScrollableState>
            <WaitingForComputer what={pick({ zh: "Swarm 看板", en: "the Swarm board", ja: "Swarm ボード" })} />
          </ScrollableState>
        ) : !snapshot && error ? (
          <ScrollableState>
            <EmptyState
              icon={{ sf: "exclamationmark.triangle", md: "warning" }}
              title={pick({ zh: "无法读取 Swarm 看板", en: "Couldn't load Swarm board", ja: "Swarm ボードを読み込めませんでした" })}
              message={error}
              action={{ title: t("common.retry"), onPress: () => void refresh() }}
            />
          </ScrollableState>
        ) : !snapshot ? (
          <ScrollableState>
            <EmptyState
              icon={{ sf: "hexagon", md: "hub" }}
              title={pick({ zh: "这个会话没有 Swarm 编队", en: "No Swarm in this session", ja: "このセッションに Swarm はありません" })}
              message={pick({
                zh: "在会话中使用 /swarm 启动多 Agent 协作后，进度、讨论板和关系图谱会实时显示在这里。",
                en: "Start a multi-agent /swarm in this session to track progress, board posts, and collaboration graphs here.",
                ja: "セッションで /swarm を開始すると、進捗や議論ボード、関係図がここに表示されます。",
              })}
              action={refreshing ? undefined : { title: t("common.refresh"), onPress: () => void refresh() }}
            />
          </ScrollableState>
        ) : (
          <>
            {/* Single-layer compact 4-view segmented control — strictly no double-layer tabs */}
            <View
              style={{
                paddingHorizontal: 16,
                paddingTop: 6,
                paddingBottom: 10,
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: colors.separator,
              }}
            >
              <View style={wide ? { width: "100%", maxWidth: 960, alignSelf: "center" } : undefined}>
                <Segmented
                  label={pick({ zh: "Swarm 视图", en: "Swarm views", ja: "Swarm ビュー" })}
                  options={tabOptions}
                  value={tab}
                  onChange={setTab}
                />
              </View>
            </View>

            {tab === "overview" ? (
              <SwarmOverviewTab
                sessionId={id}
                snapshot={snapshot}
                screenshots={screenshots}
                loadingScreenshots={loadingScreenshots}
                failedScreenshots={failedScreenshots}
                onRequestScreenshot={handleRequestScreenshot}
                onOpenScreenshot={openScreenshot}
                onOpenMembers={handleOpenMembers}
                bottomInset={bottomInset}
              />
            ) : tab === "board" ? (
              <SwarmBoardTab
                snapshot={snapshot}
                expandingSeqs={expandingSeqs}
                screenshots={screenshots}
                loadingScreenshots={loadingScreenshots}
                onExpandPost={expandPost}
                onRequestScreenshot={handleRequestScreenshot}
                onOpenScreenshot={openScreenshot}
                bottomInset={bottomInset}
              />
            ) : tab === "members" ? (
              <SwarmMembersTab sessionId={id} snapshot={snapshot} bottomInset={bottomInset} />
            ) : (
              <SwarmGraphTab sessionId={id} snapshot={snapshot} bottomInset={bottomInset} />
            )}
          </>
        )}
      </View>

      <SwarmScreenshotModal
        screenshots={modalGallery?.items ?? []}
        activeIndex={modalGallery?.index ?? null}
        loaded={screenshots}
        loadingPaths={loadingScreenshots}
        failedPaths={failedScreenshots}
        onRequestLoad={handleRequestScreenshot}
        onSelectIndex={(index) => setModalGallery((prev) => (prev ? { ...prev, index } : null))}
        onClose={() => setModalGallery(null)}
      />
    </AdaptivePage>
  );
}
