import { groupProjects, type ProjectGroup } from "@linkshell/client-core";
import { router, Stack, useIsFocused } from "expo-router";
import { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { AdaptiveGrid } from "@/components/adaptive-page";
import { Text } from "@/components/fixed-text";
import { HeaderActions } from "@/components/header-actions";
import { useNavChrome } from "@/lib/use-nav-chrome";
import { useContentWidth } from "@/lib/content-width";
import { ConnectionBanner } from "@/components/connection-banner";
import { BranchTag } from "@/components/branch-tag";
import { haptics } from "@/lib/haptics";
import { Icon } from "@/components/icon";
import { useLocale, type Locale } from "@/lib/locale";
import { headerBarMaterial } from "@/lib/bar-material";
import { pickLocaleText } from "@/lib/locale-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { StatusDot } from "@/components/status";
import { needsAttention } from "@/lib/describe";
import { ListRow, positionOf, type RowPosition } from "@/components/session-row";
import { EmptyState, LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { useClient, useConnection, useConnectionStatus, useHasComputer, useRetainedComputers } from "@/lib/client";
import { listComputers, useComputers, type Computer } from "@/lib/computers";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { useAccount } from "@/lib/account";
import { getHomeScope } from "@/lib/home-sort-store";
import { projectOverviewFromPool, type ProjectOverview } from "@/lib/project-overview";
import { Welcome } from "@/components/welcome";
import { relativeTime, shortPath } from "@/lib/format";
import { useNow } from "@/lib/use-now";
import { colors } from "@/theme/colors";
import { NEW_SESSION } from "@/components/new-session-action";
import { PageSearch, StatusBarFade } from "@/components/page-header";
import { type, radius } from "@/theme/type";

function openProject(project: ProjectGroup, computerKey?: string) {
  if (computerKey) useComputers.getState().select(computerKey);
  router.push({ pathname: "/projects/detail", params: { cwd: project.cwd, ...(project.generated ? { generated: "1" } : {}), ...(computerKey ? { computerKey } : {}) } });
}

function activityOf(project: ProjectGroup, locale: Locale): string {
  const waiting = project.sessions.filter(needsAttention).length;
  const running = project.sessions.filter((session) => session.state === "running").length;
  return [
    waiting ? pickLocaleText(locale, { zh: `${waiting} 等你处理`, en: `${waiting} need you`, ja: `確認待ち ${waiting}` }) : "",
    running ? pickLocaleText(locale, { zh: `${running} 运行中`, en: `${running} running`, ja: `実行中 ${running}` }) : "",
  ].filter(Boolean).join(" · ");
}

function ProjectCard({ project, now, computerKey }: { project: ProjectGroup; now: number; computerKey?: string }) {
  const { locale, pick } = useLocale();
  const activity = activityOf(project, locale);
  const hasWaiting = project.sessions.some((session) => session.state === "waiting" || session.pendingPermissions > 0 || Boolean(session.asyncQuestions?.length));
  const hasRunning = project.sessions.some((session) => session.state === "running");
  return (
    <Pressable
      onPress={() => openProject(project, computerKey)}
      accessibilityRole="button"
      accessibilityLabel={pick({ zh: `${project.name}，${project.sessionCount} 个会话`, en: `${project.name}, ${enSessions(project.sessionCount)}`, ja: `${project.name}、${project.sessionCount} 件のセッション` })}
      style={({ pressed }) => ({
        flex: 1,
        padding: 15,
        gap: 6,
        minHeight: 100,
        borderRadius: radius.card,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
        backgroundColor: pressed ? colors.fill : colors.card,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        {hasWaiting || hasRunning ? (
          <StatusDot color={hasWaiting ? colors.waiting : colors.running} />
        ) : (
          <Icon
            sf={project.generated ? "bubble.left.and.bubble.right" : "folder"}
            md={project.generated ? "forum" : "folder"}
            size={14}
            color={colors.tertiaryLabel}
          />
        )}
        <Text numberOfLines={1} style={[type.headline, { flex: 1, color: colors.label }]}>{project.name}</Text>
        <Text style={[type.caption, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{relativeTime(project.lastActiveAt, now)}</Text>
      </View>
      <Text numberOfLines={1} ellipsizeMode="middle" style={[type.caption, { color: colors.secondaryLabel }]}>
        {project.generated ? pick({ zh: "Codex 自动创建的会话目录", en: "Folder Codex created for sessions", ja: "Codex が自動作成したフォルダ" }) : shortPath(project.cwd)}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: "auto", paddingTop: 6 }}>
        <Text style={[type.caption, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>{pick({ zh: `${project.sessionCount} 会话`, en: enSessions(project.sessionCount), ja: `${project.sessionCount} セッション` })}</Text>
        {project.branch ? <BranchTag branch={project.branch} font={type.caption} max={18} /> : null}
        {activity ? (
          <Text style={[type.caption, { color: hasWaiting ? colors.waiting : colors.accent, fontWeight: "600", marginLeft: "auto" }]}>
            {activity}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

// English needs the singular; Chinese and Japanese counters don't inflect.
function enSessions(count: number): string {
  return `${count} session${count === 1 ? "" : "s"}`;
}

function parentOf(path: string): string {
  const cut = path.replace(/[\\/]+$/, "").search(/[\\/][^\\/]*$/);
  return cut > 0 ? path.slice(0, cut) : path;
}

function ProjectRow({ project, position, now, computerKey }: { project: ProjectGroup; position: RowPosition; now: number; computerKey?: string }) {
  const { locale, pick } = useLocale();
  const activity = activityOf(project, locale);
  const where = project.generated ? pick({ zh: "Codex 自动创建", en: "Created by Codex", ja: "Codex が作成" }) : parentOf(shortPath(project.cwd));
  const count = pick({ zh: `${project.sessionCount} 个会话`, en: enSessions(project.sessionCount), ja: `${project.sessionCount} 件のセッション` });
  return (
    <ListRow
      leading={<Icon sf={project.generated ? "bubble.left.and.bubble.right.fill" : "square.stack.3d.up.fill"} md={project.generated ? "forum" : "stacks"} size={20} color={colors.accent} />}
      title={project.name}
      titleTag={project.branch ? <BranchTag branch={project.branch} font={type.footnote} max={20} /> : undefined}
      time={relativeTime(project.lastActiveAt, now)}
      // The folder it is in, not its own name again: enough to tell two of one name apart.
      detail={`${where} · ${count}${activity ? ` · ${activity}` : ""}`}
      position={position}
      onPress={() => openProject(project, computerKey)}
      accessibilityLabel={pick({ zh: `${project.name}，${count}`, en: `${project.name}, ${count}`, ja: `${project.name}、${count}` })}
    />
  );
}

function ComputerProjects({ computer, overview, query, now, wide }: {
  computer: Computer;
  overview: ProjectOverview;
  query: string;
  now: number;
  wide: boolean;
}) {
  const names = useComputerNames((state) => state.names);
  const { pick } = useLocale();
  const name = computerDisplayName(computer, names);
  const projects = groupProjects(overview.projects, overview.sessions).filter((project) => !query || `${name} ${project.name} ${project.cwd} ${project.paths.join(" ")}`.toLowerCase().includes(query));
  return (
    <View style={{ gap: 8, marginTop: 20 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
        <Icon sf="laptopcomputer" md="computer" size={18} color={colors.secondaryLabel} />
        <Text numberOfLines={1} style={[type.headline, { flex: 1, color: colors.label }]}>{name}</Text>
        <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{overview.loaded ? pick({ zh: `${projects.length} 个项目`, en: `${projects.length} project${projects.length === 1 ? "" : "s"}`, ja: `${projects.length} 件のプロジェクト` }) : ""}</Text>
      </View>
      {overview.error ? (
        <Pressable accessibilityRole="button" onPress={() => { useComputers.getState().select(computer.key); router.push("/computer"); }} style={{ padding: 12 }}>
          <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{overview.error} · {pick({ zh: "查看电脑", en: "View computer", ja: "PC を表示" })}</Text>
        </Pressable>
      ) : !overview.loaded ? <LoadingState label={pick({ zh: "正在读取项目…", en: "Loading projects…", ja: "プロジェクトを読み込み中…" })} /> : null}
      {overview.loaded && projects.length === 0 ? <Text style={[type.footnote, { color: colors.secondaryLabel, padding: 12 }]}>{query ? pick({ zh: "没有匹配的项目", en: "No matching projects", ja: "一致するプロジェクトはありません" }) : pick({ zh: "还没有项目", en: "No projects yet", ja: "プロジェクトはまだありません" })}</Text> : null}
      {wide ? <AdaptiveGrid minimum={310}>{projects.map((project) => <ProjectCard key={project.key} project={project} now={now} computerKey={computer.key} />)}</AdaptiveGrid> : projects.map((project, index) => <ProjectRow key={project.key} project={project} position={positionOf(index, projects.length)} now={now} computerKey={computer.key} />)}
      {overview.partial ? <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "显示最近活动，进入项目可加载更早的会话。", en: "Showing recent activity. Open a project to load older sessions.", ja: "最近のアクティビティを表示中。プロジェクトを開くと以前のセッションも読み込めます。" })}</Text> : null}
    </View>
  );
}

export function ProjectsScreen() {
  const { t, pick } = useLocale();
  const { fontScale } = useWindowDimensions();
  const chrome = useNavChrome();
  const cardMinimum = 310;
  const wide = useContentWidth() >= Math.round((cardMinimum * 2 + 48) * Math.max(1, fontScale));
  const autoInset = !chrome.inlineControls && Platform.OS === "ios";
  const scopeOptions = [
    ["current", pick({ zh: "当前电脑", en: "This computer", ja: "この PC" })],
    ["all", pick({ zh: "所有电脑", en: "All computers", ja: "すべて" })],
  ] as const;
  const searchPlaceholder = pick({ zh: "搜索项目", en: "Search projects", ja: "プロジェクトを検索" });
  const projects = useClient((state) => state.projects);
  const sessions = useClient((state) => state.sessions);
  const sessionsNextBefore = useClient((state) => state.sessionsNextBefore);
  const sessionsError = useClient((state) => state.sessionsError);
  const loaded = useClient((state) => state.sessionsLoaded);
  const status = useClient((state) => state.status);
  const displayStatus = useConnectionStatus();
  const offline = unreachable(displayStatus);
  const hasComputer = useHasComputer();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"current" | "all">(() => getHomeScope());
  const focused = useIsFocused();
  const { computer: selected } = useConnection();
  const signedIn = useAccount((state) => Boolean(state.session));
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const computers = useMemo(() => listComputers({ saved, live, lanHosts }), [saved, live, lanHosts]);
  const effectiveScope: "current" | "all" = computers.length > 1 ? scope : "current";
  const retained = useRetainedComputers(computers, effectiveScope === "all" && focused);
  const now = useNow();
  const currentOverview: ProjectOverview = status === "locked"
    ? { projects: [], sessions: [], loaded: false, partial: false, error: pick({ zh: "请先输入这台电脑的访问密码", en: "Enter this computer's access password first", ja: "先にこの PC のアクセスパスワードを入力してください" }) }
    : { projects, sessions: Object.values(sessions), loaded, partial: sessionsNextBefore !== undefined,
      error: displayStatus === "connecting" ? undefined : sessionsError ?? (offline ? pick({ zh: "正在恢复连接；以下为上次读取的项目", en: "Reconnecting. Showing projects from the last load", ja: "再接続中。前回読み込んだプロジェクトを表示しています" }) : undefined) };
  const overviewsByComputer = useMemo(() => {
    if (effectiveScope !== "all") return {};
    const out: Record<string, ProjectOverview> = {};
    for (const computer of computers) {
      out[computer.key] =
        computer.key === selected.key
          ? currentOverview
          : projectOverviewFromPool(computer, retained.connections[computer.key], retained.offlineSnapshots[computer.key], signedIn);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `retained.version` reflects pooled store mutations.
  }, [effectiveScope, computers, selected.key, currentOverview, retained.connections, retained.offlineSnapshots, retained.version, signedIn]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const grouped = groupProjects(projects, Object.values(sessions));
    return q ? grouped.filter((p) => `${p.name} ${p.cwd} ${p.paths.join(" ")}`.toLowerCase().includes(q)) : grouped;
  }, [projects, sessions, query]);

  return (
    <>
      <Stack.Screen options={{ title: "", headerShown: !chrome.inlineControls, headerTransparent: true, headerLargeTitleEnabled: false, ...headerBarMaterial() }} />
      <ScrollView
        contentInsetAdjustmentBehavior={autoInset ? "automatic" : "never"}
        keyboardDismissMode="on-drag"
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{
          paddingHorizontal: wide ? 20 : 16,
          paddingTop: chrome.inlineControls ? chrome.inlineTopPadding : 16,
          paddingBottom: 32 + (autoInset ? 0 : chrome.bottomInset),
          ...(wide ? { width: "100%", maxWidth: 1120, alignSelf: "center" } : null),
        }}
      >
        {!chrome.inlineControls ? <HeaderActions actions={[{ ...NEW_SESSION, kind: "button" }]} /> : null}
        {wide ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10, minHeight: 46, paddingBottom: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flexShrink: 1, minWidth: 0 }}>
              <Text accessibilityRole="header" numberOfLines={1} style={[type.title, { color: colors.label, flexShrink: 1 }]}>
                {t("nav.projects")}
              </Text>
              {effectiveScope === "current" && loaded ? (
                <Text style={[type.subhead, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"], fontWeight: "500" }]}>
                  {shown.length}
                </Text>
              ) : null}
            </View>
            <View style={{ flex: 1, minWidth: 8 }} />
            {computers.length > 1 ? (
              <View
                accessibilityRole="tablist"
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.fill,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  padding: 3,
                  minWidth: 164,
                  flexShrink: 1,
                }}
              >
                {scopeOptions.map(([value, label]) => (
                  <Pressable
                    key={value}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: scope === value }}
                    onPress={() => {
                      haptics.selection();
                      setScope(value);
                    }}
                    style={{
                      flex: 1,
                      minWidth: 72,
                      minHeight: 30,
                      paddingHorizontal: 10,
                      // Concentric with the track's control radius inside its 3pt padding.
                      borderRadius: radius.control - 3,
                      borderCurve: "continuous",
                      justifyContent: "center",
                      alignItems: "center",
                      backgroundColor: scope === value ? colors.card : "transparent",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={[type.caption, { color: scope === value ? colors.label : colors.secondaryLabel, fontWeight: scope === value ? "600" : "500" }]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <View style={{ width: 220, minWidth: 150, flexShrink: 1 }}>
              <PageSearch compact value={query} onChangeText={setQuery} placeholder={searchPlaceholder} />
            </View>
            {chrome.inlineControls ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={NEW_SESSION.label}
                onPress={() => {
                  haptics.selection();
                  NEW_SESSION.onPress();
                }}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 36,
                  height: 36,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? colors.fillStrong : colors.fill,
                })}
              >
                <Icon sf="square.and.pencil" md="edit_square" size={16} color={colors.label} />
              </Pressable>
            ) : null}
          </View>
        ) : (
          <View style={{ gap: 12 }}>
            <PageSearch value={query} onChangeText={setQuery} placeholder={searchPlaceholder} action={chrome.inlineControls ? NEW_SESSION : undefined} />
            {computers.length > 1 ? (
              <View
                accessibilityRole="tablist"
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.fill,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  padding: 3,
                }}
              >
                {scopeOptions.map(([value, label]) => (
                  <Pressable
                    key={value}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: scope === value }}
                    onPress={() => setScope(value)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      minHeight: 38,
                      paddingHorizontal: 10,
                      // Concentric with the track's control radius inside its 3pt padding.
                      borderRadius: radius.control - 3,
                      borderCurve: "continuous",
                      justifyContent: "center",
                      alignItems: "center",
                      backgroundColor: scope === value ? colors.card : "transparent",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={[type.subhead, { color: scope === value ? colors.label : colors.secondaryLabel, fontWeight: scope === value ? "600" : "500" }]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        )}
        {effectiveScope === "current" ? <ConnectionBanner /> : null}
        {!hasComputer ? (
          <Welcome />
        ) : effectiveScope === "all" ? (
          <View>{computers.map((computer) => <ComputerProjects key={computer.key} computer={computer} overview={overviewsByComputer[computer.key] ?? currentOverview} query={query.trim().toLowerCase()} now={now} wide={wide} />)}</View>
        ) : status === "locked" ? (
          <LockedComputer />
        ) : !loaded ? (
          offline ? <WaitingForComputer what={pick({ zh: "电脑上的项目", en: "the computer's projects", ja: "PC 上のプロジェクト" })} /> : <LoadingState label={pick({ zh: "正在读取项目…", en: "Loading projects…", ja: "プロジェクトを読み込み中…" })} />
        ) : shown.length === 0 ? (
          query ? (
            <EmptyState icon={{ sf: "magnifyingglass", md: "search" }} title={pick({ zh: `没有匹配“${query}”的项目`, en: `No projects match “${query}”`, ja: `「${query}」に一致するプロジェクトはありません` })} />
          ) : (
            <EmptyState
              icon={{ sf: "square.stack.3d.up", md: "stacks" }}
              title={pick({ zh: "还没有项目", en: "No projects yet", ja: "プロジェクトはまだありません" })}
              message={pick({ zh: "在工作目录里开始会话后，可以在这里按项目查看进展。", en: "Start a session in a working folder to follow progress here by project.", ja: "作業フォルダでセッションを始めると、ここでプロジェクトごとに進捗を確認できます。" })}
            />
          )
        ) : wide ? (
          <View style={{ marginTop: 10 }}>
            <AdaptiveGrid minimum={cardMinimum}>
              {shown.map((project) => <ProjectCard key={project.key} project={project} now={now} computerKey={selected.key} />)}
            </AdaptiveGrid>
          </View>
        ) : (
          <View style={{ marginTop: 8 }}>
            {shown.map((project, index) => (
              <ProjectRow key={project.key} project={project} position={positionOf(index, shown.length)} now={now} computerKey={selected.key} />
            ))}
          </View>
        )}
      </ScrollView>
      {/* Without a native bar (iOS draws one only beside a side toolbar), content would run under the clock. */}
      {Platform.OS !== "ios" || chrome.inlineControls ? <StatusBarFade /> : null}
    </>
  );
}
