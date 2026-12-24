import { useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { AppMenu } from "@/components/app-menu";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { NEW_SESSION } from "@/components/new-session-action";
import { PageSearch } from "@/components/page-header";
import { haptics } from "@/lib/haptics";
import type { HomeSortMode } from "@/lib/home-sort";
import { useLocale } from "@/lib/locale";
import type { HomeFilterMode } from "@/lib/session-attention";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { PadSpringPressable } from "./pad-motion";

interface SidebarFilterChip {
  key: HomeFilterMode;
  label: string;
  count?: number;
}

/**
 * Compact 46pt single-row sidebar header exclusive to iPad's split rail layout.
 * Keeps search & status filters tucked behind the search button until needed.
 */
export function PadSidebarHeader({
  summary,
  lowBatteryBanner,
  query,
  onChangeQuery,
  searching,
  filter,
  onChangeFilter,
  filterChips,
  sortMode,
  onChangeSortMode,
}: {
  summary: ReactNode;
  lowBatteryBanner: ReactNode;
  query: string;
  onChangeQuery: (text: string) => void;
  searching: boolean;
  filter: HomeFilterMode;
  onChangeFilter: (next: HomeFilterMode) => void;
  filterChips: SidebarFilterChip[];
  sortMode: HomeSortMode;
  onChangeSortMode: (next: HomeSortMode) => void;
}) {
  const { t, pick } = useLocale();
  const [searchOpen, setSearchOpen] = useState(false);
  const expanded = searchOpen || searching || filter !== "all";

  return (
    <View style={{ paddingBottom: expanded ? 8 : 2, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 46 }}>
        <View style={{ flex: 1, minWidth: 0 }}>{summary}</View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <AppMenu
            title={pick({ zh: "会话排序方式", en: "Sort & group sessions", ja: "セッションの並び替え" })}
            shouldOpenOnLongPress={false}
            onOpenMenu={() => haptics.selection()}
            actions={[
              {
                id: "project",
                title: pick({ zh: "按项目分组", en: "Group by Project", ja: "プロジェクト別" }),
                image: "folder",
                state: sortMode === "project" ? "on" : "off",
              },
              {
                id: "recent",
                title: pick({ zh: "按最近活跃时间", en: "Sort by Recent Activity", ja: "最近のアクティビティ順" }),
                image: "clock",
                state: sortMode === "recent" ? "on" : "off",
              },
            ]}
            onPressAction={({ nativeEvent }) => onChangeSortMode(nativeEvent.event as HomeSortMode)}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={
                sortMode === "project"
                  ? pick({ zh: "按项目分组", en: "Group by Project", ja: "プロジェクト別" })
                  : pick({ zh: "按最近活跃时间", en: "Sort by Recent Activity", ja: "最近のアクティビティ順" })
              }
              hitSlop={4}
              style={{
                width: 32,
                height: 32,
                borderRadius: radius.control,
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: sortMode === "project" ? colors.accentSoft : colors.fill,
              }}
            >
              <Icon
                sf={sortMode === "project" ? "folder" : "arrow.up.arrow.down"}
                md={sortMode === "project" ? "folder_open" : "sort"}
                size={14}
                color={sortMode === "project" ? colors.accent : colors.secondaryLabel}
              />
            </View>
          </AppMenu>
          <PadSpringPressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={t("common.search")}
            onPress={() => {
              haptics.selection();
              if (expanded) {
                if (query) onChangeQuery("");
                if (filter !== "all") onChangeFilter("all");
                setSearchOpen(false);
              } else {
                setSearchOpen(true);
              }
            }}
            hitSlop={4}
            style={{
              width: 32,
              height: 32,
              borderRadius: radius.control,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: expanded ? colors.accentSoft : colors.fill,
            }}
          >
            <Icon sf="magnifyingglass" md="search" size={14} color={expanded ? colors.accent : colors.secondaryLabel} />
          </PadSpringPressable>
          <PadSpringPressable
            accessibilityRole="button"
            accessibilityLabel={t("session.new")}
            onPress={() => {
              haptics.selection();
              NEW_SESSION.onPress();
            }}
            hitSlop={4}
            style={{
              width: 32,
              height: 32,
              borderRadius: radius.control,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.fill,
            }}
          >
            <Icon sf="square.and.pencil" md="edit_square" size={15} color={colors.label} />
          </PadSpringPressable>
        </View>
      </View>
      {lowBatteryBanner}
      {expanded ? (
        <View style={{ gap: 8 }}>
          <PageSearch compact value={query} onChangeText={onChangeQuery} placeholder={`${t("common.search")}…`} />
          {!searching && filterChips.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: 7, paddingHorizontal: 2 }}
            >
              {filterChips.map((chip) => {
                const active = filter === chip.key;
                return (
                  <PadSpringPressable
                    key={chip.key}
                    onPress={() => {
                      haptics.selection();
                      onChangeFilter(chip.key);
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={chip.label}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      height: 32,
                      paddingHorizontal: 12,
                      borderRadius: 16,
                      borderCurve: "continuous",
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: "transparent",
                      backgroundColor: active ? colors.fillStrong : "transparent",
                    }}
                  >
                    <Text
                      style={[
                        type.caption,
                        { color: active ? colors.label : colors.secondaryLabel, fontWeight: active ? "600" : "500" },
                      ]}
                    >
                      {chip.label}
                    </Text>
                    {chip.count !== undefined ? (
                      <View style={{ height: 18, alignItems: "center", justifyContent: "center" }}>
                        <Text style={[type.caption2, { color: colors.secondaryLabel, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>
                          {chip.count}
                        </Text>
                      </View>
                    ) : null}
                  </PadSpringPressable>
                );
              })}
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
