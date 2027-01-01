import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { AppMenu } from "@/components/app-menu";
import { FilterChips, type FilterChip } from "@/components/list-controls";
import { NEW_SESSION } from "@/components/new-session-action";
import { PageSearch } from "@/components/page-header";
import { haptics } from "@/lib/haptics";
import type { HomeSortMode } from "@/lib/home-sort";
import { useLocale } from "@/lib/locale";
import type { HomeFilterMode } from "@/lib/session-attention";
import { colors } from "@/theme/colors";
import { PAD_SIDEBAR_INSET, PadHeaderButton, PadHeaderGlyph, padHeader, usePadHeaderHeight } from "./pad-header";

/**
 * The sidebar's bar in iPad's split layout: the computer scope, then sort, search and new session.
 * Search and the status filters open under it, so the bar itself never changes height.
 */
export function PadSidebarHeader({
  summary,
  query,
  onChangeQuery,
  searching,
  searchOpen,
  onToggleSearch,
  filter,
  onChangeFilter,
  filterChips,
  sortMode,
  onChangeSortMode,
}: {
  summary: ReactNode;
  query: string;
  onChangeQuery: (text: string) => void;
  searching: boolean;
  searchOpen: boolean;
  onToggleSearch: () => void;
  filter: HomeFilterMode;
  onChangeFilter: (next: HomeFilterMode) => void;
  filterChips: FilterChip<HomeFilterMode>[];
  sortMode: HomeSortMode;
  onChangeSortMode: (next: HomeSortMode) => void;
}) {
  const { t, pick } = useLocale();
  const height = usePadHeaderHeight();
  const showChips = !searching && filterChips.length > 1 && (searchOpen || filter !== "all");
  const sortLabels: Record<HomeSortMode, string> = {
    recent: pick({ zh: "最近活跃", en: "Recent", ja: "最近の順" }),
    project: pick({ zh: "按项目分组", en: "By Project", ja: "プロジェクト別" }),
  };

  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, height }}>
        <View style={{ flex: 1, minWidth: 0 }}>{summary}</View>
        <View style={padHeader.group}>
          <AppMenu
            shouldOpenOnLongPress={false}
            onOpenMenu={() => haptics.selection()}
            actions={[
              { id: "recent", title: sortLabels.recent, image: "clock", state: sortMode === "recent" ? "on" : "off" },
              { id: "project", title: sortLabels.project, image: "folder", state: sortMode === "project" ? "on" : "off" },
            ]}
            onPressAction={({ nativeEvent }) => onChangeSortMode(nativeEvent.event as HomeSortMode)}
          >
            <PadHeaderGlyph
              icon={sortMode === "project" ? { sf: "folder", md: "folder_open" } : { sf: "clock", md: "schedule" }}
              label={pick({ zh: `排序：${sortLabels[sortMode]}`, en: `Sort: ${sortLabels[sortMode]}`, ja: `並び替え：${sortLabels[sortMode]}` })}
            />
          </AppMenu>
          <PadHeaderButton
            icon={searchOpen ? { sf: "xmark", md: "close" } : { sf: "magnifyingglass", md: "search" }}
            label={searchOpen ? t("common.cancel") : t("common.search")}
            active={searchOpen}
            expanded={searchOpen}
            haptic={false}
            onPress={onToggleSearch}
          />
          <PadHeaderButton icon={NEW_SESSION.icon} label={NEW_SESSION.label} onPress={NEW_SESSION.onPress} />
        </View>
        {/* The list insets this bar; the line still runs edge to edge to meet the conversation's. */}
        <View
          pointerEvents="none"
          style={{ position: "absolute", left: -PAD_SIDEBAR_INSET, right: -PAD_SIDEBAR_INSET, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }}
        />
      </View>
      {searchOpen || showChips ? (
        <View style={{ gap: 8, paddingTop: 8, paddingBottom: 4 }}>
          {searchOpen ? <PageSearch compact autoFocus value={query} onChangeText={onChangeQuery} placeholder={`${t("common.search")}…`} /> : null}
          {showChips ? <FilterChips chips={filterChips} selected={filter} onSelect={onChangeFilter} bleed={PAD_SIDEBAR_INSET} /> : null}
        </View>
      ) : null}
    </View>
  );
}
