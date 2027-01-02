import { groupProjects, type ProjectGroup } from "@linkshell/client-core";
import { router, Stack, useIsFocused } from "expo-router";
import { memo, useDeferredValue, useMemo, useRef, useState } from "react";
import { Platform, Pressable, FlatList, StyleSheet, useColorScheme, View } from "react-native";
import { RelativeTime } from "@/components/relative-time";
import { Text } from "@/components/fixed-text";
import { HeaderActions } from "@/components/header-actions";
import { useNavChrome } from "@/lib/use-nav-chrome";
import { useContentWidth } from "@/lib/content-width";
import { ConnectionBanner } from "@/components/connection-banner";
import { BranchTag } from "@/components/branch-tag";
import { Icon } from "@/components/icon";
import { useLocale } from "@/lib/locale";
import { headerBarMaterial } from "@/lib/bar-material";
import { haptics } from "@/lib/haptics";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { needsAttention } from "@/lib/describe";
import { EmptyState, LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { useClient, useConnection, useConnectionStatus, useHasComputer, useRetainedComputers } from "@/lib/client";
import { listComputers, useComputers, type Computer } from "@/lib/computers";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { useAccount } from "@/lib/account";
import { useHomeScope } from "@/lib/home-sort-store";
import { projectOverviewFromPool, type ProjectOverview } from "@/lib/project-overview";
import { Welcome } from "@/components/welcome";
import { relativeTime, shortPath } from "@/lib/format";
import { colors } from "@/theme/colors";
import { NEW_SESSION } from "@/components/new-session-action";
import { PageSearch, StatusBarFade, TabAction, TabHeading } from "@/components/page-header";
import { CONTROL_SLOP, SortControl } from "@/components/list-controls";
import { PressableFeedback, PressedWash } from "@/components/pressable-feedback";
import { ScopeSwitcher } from "@/components/scope-switcher";
import { AppMenu } from "@/components/app-menu";
import { groupTitle, listLayout, type } from "@/theme/type";

function openProject(project: ProjectGroup, computerKey?: string) {
  if (computerKey) useComputers.getState().select(computerKey);
  router.push({ pathname: "/projects/detail", params: { cwd: project.cwd, ...(project.generated ? { generated: "1" } : {}), ...(computerKey ? { computerKey } : {}) } });
}

const PROJECT_COLUMN_MIN = 310;

type ProjectSort = "recent" | "name" | "sessions";

function visibleProjects(groups: ProjectGroup[], query: string, sort: ProjectSort, computerName: string) {
  const q = query.trim().toLowerCase();
  const matchComputer = computerName.toLowerCase().includes(q);
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const group of groups) {
    if (names.has(group.name)) duplicates.add(group.name);
    names.add(group.name);
  }
  const projects = groups.filter((p) => matchComputer ||
    [p.name, p.cwd, p.branch, ...p.paths].some((value) => value?.toLowerCase().includes(q)));
  // groupProjects already orders by recent activity. Preserve that order for ties.
  if (sort === "name") projects.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === "sessions") projects.sort((a, b) => b.sessionCount - a.sessionCount);
  return { projects, duplicates };
}

const ProjectRow = memo(function ProjectRow({ project, computerKey, disambiguate, divider }: {
  project: ProjectGroup;
  computerKey: string;
  disambiguate: boolean;
  divider: boolean;
}) {
  const { pick } = useLocale();
  let waiting = 0;
  let running = 0;
  for (const session of project.sessions) {
    if (needsAttention(session)) waiting++;
    else if (session.state === "running") running++;
  }
  const activity = [
    waiting ? pick({ zh: `${waiting} 待处理`, en: `${waiting} waiting`, ja: `確認待ち ${waiting}` }) : "",
    running ? pick({ zh: `${running} 运行中`, en: `${running} running`, ja: `実行中 ${running}` }) : "",
  ].filter(Boolean).join(" · ");
  const tone = waiting ? colors.waiting : colors.running;
  const n = project.sessionCount;
  const count = pick({ zh: `${n} 个会话`, en: `${n} session${n === 1 ? "" : "s"}`, ja: `${n} 件のセッション` });
  const time = relativeTime(project.lastActiveAt, Date.now());
  const path = shortPath(project.cwd);
  // Two projects with one name are told apart by where they are; the whole short path reads, a lone "~" did not.
  const where = disambiguate ? path : "";
  return (
    <PressableFeedback
      accessibilityRole="button"
      accessibilityLabel={[project.name, path, project.branch, count, activity, time].filter(Boolean).join(" · ")}
      onPress={() => openProject(project, computerKey)}
    >
      {({ pressed }) => (
        <View>
          <PressedWash pressed={pressed} />
          {/* The session row's grid: the glyph sits on the title's line, the second line starts at the text edge. */}
          <View style={{ paddingVertical: 12, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
              <View style={{ width: listLayout.icon, alignItems: "center" }}>
                <Icon
                  sf={project.generated ? "bubble.left.and.bubble.right" : activity ? "folder.fill" : "folder"}
                  md={project.generated ? "forum" : "folder"}
                  size={19}
                  color={activity ? tone : colors.secondaryLabel}
                />
              </View>
              <Text numberOfLines={1} ellipsizeMode="middle" style={[type.callout, { flex: 1, minWidth: 0, fontWeight: "600", color: colors.label }]}>{project.name}</Text>
              <Text numberOfLines={1} style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}><RelativeTime at={project.lastActiveAt} /></Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: listLayout.icon + listLayout.gap }}>
              <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text numberOfLines={1} style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>{count}</Text>
                {where ? (
                  <Text numberOfLines={1} ellipsizeMode="middle" style={[type.footnote, { flexShrink: 1, color: colors.tertiaryLabel }]}>{where}</Text>
                ) : null}
                {project.branch ? <BranchTag branch={project.branch} font={type.footnote} /> : null}
              </View>
              {activity ? <Text numberOfLines={1} style={[type.caption, { maxWidth: "48%", fontWeight: "600", color: tone }]}>{activity}</Text> : null}
            </View>
          </View>
          {divider ? (
            <View style={{ position: "absolute", left: listLayout.icon + listLayout.gap, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
          ) : null}
        </View>
      )}
    </PressableFeedback>
  );
});

type ProjectSource = {
  computer: Computer;
  name: string;
  overview: ProjectOverview;
  result: ReturnType<typeof visibleProjects>;
};

type ProjectLine = { key: string; source: ProjectSource } & (
  | { kind: "heading" }
  | { kind: "partial" }
  | { kind: "projects"; index: number }
);

function ComputerHeading({ computer, name, overview, result, searching, expanded, toggle }: ProjectSource & {
  searching: boolean;
  expanded: boolean;
  toggle: () => void;
}) {
  const { pick } = useLocale();
  const count = result.projects.length;
  if (searching && overview.loaded && !count && !overview.error) return null;
  return (
    <View style={{ marginTop: 10 }}>
      <Pressable
        disabled={searching}
        accessibilityRole={searching ? "header" : "button"}
        accessibilityState={{ expanded }}
        onPress={() => { haptics.selection(); toggle(); }}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 44, opacity: pressed ? 0.55 : 1 })}
      >
        <Text numberOfLines={1} style={[groupTitle, { flexShrink: 1, color: colors.label }]}>{name}</Text>
        <View style={{ flex: 1 }} />
        {overview.loaded ? (
          <Text style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
            {pick({ zh: `${count} 个项目`, en: `${count} project${count === 1 ? "" : "s"}`, ja: `${count} 件のプロジェクト` })}
          </Text>
        ) : null}
        {!searching ? <Icon sf={expanded ? "chevron.down" : "chevron.right"} md={expanded ? "expand_more" : "chevron_right"} size={13} weight="semibold" color={colors.secondaryLabel} /> : null}
      </Pressable>
      {expanded ? (
        <>
          {overview.error ? (
            <Pressable accessibilityRole="button" onPress={() => { useComputers.getState().select(computer.key); router.push("/computer"); }} style={({ pressed }) => ({ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.6 : 1 })}>
              <Text style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>{overview.error}</Text>
              <Text style={[type.footnote, { color: colors.accent }]}>{pick({ zh: "查看电脑", en: "View computer", ja: "PC を表示" })}</Text>
            </Pressable>
          ) : !overview.loaded ? <LoadingState label={pick({ zh: "正在读取项目…", en: "Loading projects…", ja: "プロジェクトを読み込み中…" })} /> : null}
          {overview.loaded && !count ? <Text style={[type.footnote, { color: colors.secondaryLabel, paddingVertical: 12 }]}>{searching ? pick({ zh: "没有匹配的项目", en: "No matching projects", ja: "一致するプロジェクトはありません" }) : pick({ zh: "还没有项目", en: "No projects yet", ja: "プロジェクトはまだありません" })}</Text> : null}
        </>
      ) : null}
    </View>
  );
}

export function ProjectsScreen() {
  useColorScheme();
  const { t, pick } = useLocale();
  const { fontScale } = useWindowDimensions();
  const chrome = useNavChrome();
  const width = useContentWidth();
  const wide = width >= Math.round((PROJECT_COLUMN_MIN * 2 + 2 * listLayout.inset + 14) * Math.max(1, fontScale));
  const autoInset = !chrome.inlineControls && Platform.OS === "ios";
  const [sort, setSort] = useState<ProjectSort>("recent");
  const sortOptions = [
    { value: "recent", label: pick({ zh: "最近活跃", en: "Recent", ja: "最近の順" }), image: "clock", icon: { sf: "clock", md: "schedule" } },
    { value: "name", label: pick({ zh: "项目名称", en: "Name", ja: "名前順" }), image: "textformat", icon: { sf: "textformat", md: "sort_by_alpha" } },
    { value: "sessions", label: pick({ zh: "会话数量", en: "Session count", ja: "セッション数" }), image: "bubble.left.and.bubble.right", icon: { sf: "bubble.left.and.bubble.right", md: "forum" } },
  ] as const;
  const searchPlaceholder = pick({ zh: "搜索项目", en: "Search projects", ja: "プロジェクトを検索" });
  const focused = useIsFocused();
  const { computer: selected, store } = useConnection();
  const frozen = useRef({ store, projects: store.getState().projects, sessions: store.getState().sessions });
  const projects = useClient((state) => focused || state.status === "locked" || frozen.current.store !== store ? state.projects : frozen.current.projects);
  const sessions = useClient((state) => focused || state.status === "locked" || frozen.current.store !== store ? state.sessions : frozen.current.sessions);
  frozen.current = { store, projects, sessions };
  const sessionsNextBefore = useClient((state) => state.sessionsNextBefore);
  const sessionsError = useClient((state) => state.sessionsError);
  const loaded = useClient((state) => state.sessionsLoaded);
  const status = useClient((state) => state.status);
  const displayStatus = useConnectionStatus();
  const offline = unreachable(displayStatus);
  const hasComputer = useHasComputer();
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  // One scope for both tabs: what "which computers am I looking at" means does not change with the tab.
  const scope = useHomeScope();
  const names = useComputerNames((state) => state.names);
  const signedIn = useAccount((state) => Boolean(state.session));
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const computers = useMemo(() => listComputers({ saved, live, lanHosts }), [saved, live, lanHosts]);
  const effectiveScope: "current" | "all" = computers.length > 1 ? scope : "current";
  const retained = useRetainedComputers(computers, effectiveScope === "all" && focused, "metadata");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const currentOverview = useMemo<ProjectOverview>(() => status === "locked"
    ? { projects: [], sessions: [], loaded: false, partial: false, error: pick({ zh: "请先输入这台电脑的访问密码", en: "Enter this computer's access password first", ja: "先にこの PC のアクセスパスワードを入力してください" }) }
    : { projects, sessions: Object.values(sessions), loaded, partial: sessionsNextBefore !== undefined,
      error: displayStatus === "connecting" ? undefined : sessionsError ?? (offline ? pick({ zh: "正在恢复连接；以下为上次读取的项目", en: "Reconnecting. Showing projects from the last load", ja: "再接続中。前回読み込んだプロジェクトを表示しています" }) : undefined) },
    [status, pick, projects, sessions, loaded, sessionsNextBefore, displayStatus, sessionsError, offline]);
  // Group sessions once per data update, not on every search keystroke.
  const sources = useMemo(() => {
    const scopeComputers = effectiveScope === "all" ? computers : [selected];
    return scopeComputers.map((computer) => {
      const overview = computer.key === selected.key
        ? currentOverview
        : projectOverviewFromPool(
            computer,
            retained.connections[computer.key],
            retained.offlineSnapshots[computer.key],
            signedIn,
            retained.pendingKeys.has(computer.key),
          );
      const name = computerDisplayName(computer, names);
      return { computer, name, overview, projects: groupProjects(overview.projects, overview.sessions) };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pooled stores mutate independently of membership.
  }, [effectiveScope, computers, selected, currentOverview, names, retained.connections, retained.pendingKeys, retained.offlineSnapshots, retained.version, signedIn]);

  const currentSort = sortOptions.find((option) => option.value === sort) ?? sortOptions[0];
  // A computer whose projects loaded is one that answered.
  const onlineCount = sources.filter(({ overview }) => overview.loaded && !overview.error).length;
  const deferredQuery = useDeferredValue(query);
  const searching = !!deferredQuery.trim();
  const groups = useMemo(() => sources.map(({ projects, ...source }) => ({
    ...source, result: visibleProjects(projects, deferredQuery, sort, source.name),
  })), [sources, deferredQuery, sort]);
  const shown = effectiveScope === "current" ? groups[0]?.result : undefined;
  const noResults = <EmptyState icon={{ sf: "magnifyingglass", md: "search" }} title={pick({ zh: `没有匹配“${query}”的项目`, en: `No projects match “${query}”`, ja: `「${query}」に一致するプロジェクトはありません` })} />;
  const noMatches = searching && groups.length > 0 && groups.every(({ overview, result }) => overview.loaded && !overview.error && !result.projects.length);

  // Virtualize full rows, so a group heading spans every column and stays
  // collapsible even after it has scrolled out of the render window.
  const columns = wide ? Math.min(3, Math.max(1, Math.floor(
    (Math.min(width, 1120) - 2 * listLayout.inset + 14) / (PROJECT_COLUMN_MIN + 14),
  ))) : 1;
  const lines = useMemo(() => {
    const rows: ProjectLine[] = [];
    if (!hasComputer || (effectiveScope === "current" && (!loaded || status === "locked"))) return rows;
    for (const source of groups) {
      const { computer: { key }, overview, result } = source;
      if (effectiveScope === "all") {
        if (searching && overview.loaded && !result.projects.length && !overview.error) continue;
        rows.push({ key: "heading:" + key, kind: "heading", source });
        if (!searching && collapsed.has(key)) continue;
      }
      for (let index = 0; index < result.projects.length; index += columns) {
        rows.push({ key: JSON.stringify([key, result.projects[index]!.key]), kind: "projects", source, index });
      }
      if (effectiveScope === "all" && overview.partial) rows.push({ key: "partial:" + key, kind: "partial", source });
    }
    return rows;
  }, [groups, hasComputer, effectiveScope, loaded, status, searching, collapsed, columns]);

  return (
    <>
      <Stack.Screen options={{ title: "", headerShown: !chrome.inlineControls, headerTransparent: true, headerLargeTitleEnabled: false, ...headerBarMaterial() }} />
      {hasComputer && !chrome.inlineControls ? <HeaderActions actions={[{ ...NEW_SESSION, kind: "button" }]} /> : null}
      <FlatList
        data={lines}
        renderItem={({ item }) => {
          const { computer: { key }, result } = item.source;
          if (item.kind === "heading") return (
            <ComputerHeading {...item.source} searching={searching} expanded={searching || !collapsed.has(key)}
              toggle={() => setCollapsed((prev) => {
                const next = new Set(prev);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })} />
          );
          if (item.kind === "partial") return <Text style={[type.footnote, { color: colors.secondaryLabel, paddingVertical: 6 }]}>{pick({ zh: "显示最近活动，进入项目可加载更早的会话。", en: "Showing recent activity. Open a project to load older sessions.", ja: "最近のアクティビティを表示中。プロジェクトを開くと以前のセッションも読み込めます。" })}</Text>;
          const index = item.index;
          return (
            <View style={{ flexDirection: "row", gap: 14, marginTop: wide && index ? 14 : 0 }}>
              {Array.from({ length: columns }, (_, offset) => {
                const project = result.projects[index + offset];
                return (
                  <View key={offset} style={{ flex: 1, minWidth: 0 }}>
                    {project ? <ProjectRow project={project} computerKey={key} disambiguate={result.duplicates.has(project.name)}
                      divider={wide || index + offset < result.projects.length - 1} /> : null}
                  </View>
                );
              })}
            </View>
          );
        }}
        contentInsetAdjustmentBehavior={autoInset ? "automatic" : "never"}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        stickyHeaderIndices={[0]}
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{
          paddingHorizontal: listLayout.inset,
          paddingBottom: 32 + (autoInset ? 0 : chrome.bottomInset),
          ...(wide ? { width: "100%", maxWidth: 1120, alignSelf: "center" } : null),
        }}
        ListHeaderComponent={
          <View style={{ backgroundColor: colors.background, paddingTop: chrome.inlineControls ? chrome.inlineTopPadding : 16, paddingBottom: 6 }}>
            <TabHeading
              title={t("nav.projects")}
              count={effectiveScope === "current" && loaded ? shown?.projects.length : undefined}
              search={searchOpen ? <PageSearch compact autoFocus value={query} onChangeText={setQuery} placeholder={searchPlaceholder} /> : null}
            >
              {hasComputer ? (
                <TabAction expanded={searchOpen} label={searchOpen ? t("common.cancel") : searchPlaceholder}
                  icon={searchOpen ? { sf: "xmark", md: "close" } : { sf: "magnifyingglass", md: "search" }}
                  onPress={() => { setQuery(""); setSearchOpen(!searchOpen); }} />
              ) : null}
              {hasComputer && chrome.inlineControls ? (
                <TabAction icon={NEW_SESSION.icon} label={NEW_SESSION.label} onPress={NEW_SESSION.onPress} />
              ) : null}
            </TabHeading>
            {hasComputer ? (
              // 2 pt under the heading, as on the Sessions tab, so the row sits at one height on both.
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 2 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <ScopeSwitcher allScope={effectiveScope === "all"} onlineCount={onlineCount} totalCount={computers.length} />
                </View>
                <AppMenu
                  onOpenMenu={() => haptics.selection()}
                  actions={sortOptions.map(({ value, label, image }) => ({ id: value, title: label, image, state: sort === value ? "on" : "off" }))}
                  onPressAction={({ nativeEvent }) => setSort(nativeEvent.event as ProjectSort)}
                >
                  <View accessible accessibilityRole="button" hitSlop={CONTROL_SLOP}
                    accessibilityLabel={pick({ zh: `排序：${currentSort.label}`, en: `Sort: ${currentSort.label}`, ja: `並び替え：${currentSort.label}` })}>
                    <SortControl icon={currentSort.icon} label={currentSort.label} />
                  </View>
                </AppMenu>
              </View>
            ) : null}
            {effectiveScope === "current" ? <ConnectionBanner /> : null}
          </View>
        }
        ListEmptyComponent={!hasComputer ? (
          <Welcome />
        ) : effectiveScope === "all" ? (
          noMatches ? noResults : null
        ) : status === "locked" ? (
          <LockedComputer />
        ) : !loaded ? (
          offline ? <WaitingForComputer what={pick({ zh: "电脑上的项目", en: "the computer's projects", ja: "PC 上のプロジェクト" })} /> : <LoadingState label={pick({ zh: "正在读取项目…", en: "Loading projects…", ja: "プロジェクトを読み込み中…" })} />
        ) : !shown?.projects.length ? (
          searching ? noResults : (
            <EmptyState
              icon={{ sf: "folder", md: "folder" }}
              title={pick({ zh: "还没有项目", en: "No projects yet", ja: "プロジェクトはまだありません" })}
              message={pick({ zh: "在工作目录里开始会话后，可以在这里按项目查看进展。", en: "Start a session in a working folder to follow progress here by project.", ja: "作業フォルダでセッションを始めると、ここでプロジェクトごとに進捗を確認できます。" })}
            />
          )
        ) : null}
      />
      {/* Without a native bar (iOS draws one only beside a side toolbar), content would run under the clock. */}
      {Platform.OS !== "ios" || chrome.inlineControls ? <StatusBarFade /> : null}
    </>
  );
}
