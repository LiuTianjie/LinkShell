import type { SessionSummary, WorktreeEntry } from "@linkshell/wire";
import { groupProjects, hasHostFeature, projectLocation, sameProjectDirectory, type ProjectGroup } from "@linkshell/client-core";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Alert, Pressable, FlatList, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { BranchTag } from "@/components/branch-tag";
import { Icon } from "@/components/icon";
import { NEW_SESSION } from "@/components/new-session-action";
import { TabAction, TabHeading } from "@/components/page-header";
import { SectionHeader } from "@/components/section-header";
import { SessionRow } from "@/components/session-row";
import { TerminalRow } from "@/components/terminal-row";
import { useTerminals } from "@/lib/terminals";
import { EmptyState, LoadingState, WaitingForComputer, unreachable } from "@/components/state-views";
import { errorCode } from "@/lib/action-error";
import { useActions, useClient, useConnection, useConnectionRecovering, useConnectionStatus } from "@/lib/client";
import { listComputers, retryComputerDiscovery, useComputerDiscovery, useComputers } from "@/lib/computers";
import { haptics } from "@/lib/haptics";
import { baseName, shortPath } from "@/lib/format";
import { describeActionError, useLocale } from "@/lib/locale";
import { currentLocale, pickLocaleText, type Locale } from "@/lib/locale-text";
import { useNavChrome } from "@/lib/use-nav-chrome";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { branchLabel } from "@/lib/worktree";
import { colors } from "@/theme/colors";
import { listLayout, type } from "@/theme/type";
import { useFloatingTabInset } from "@/components/floating-tabs";
import { HeaderActions, type HeaderAction } from "@/components/header-actions";
import { useContentWidth } from "@/lib/content-width";

/** A session row: two lines and its padding. */
const ROW_HEIGHT = 68;
/** What stands above and below the list on a wide screen: the bars, the heading and the path. */
const PAGE_CHROME = 190;
/** One column of sessions reads like the archive and the Computers tab: no wider than this. */
const COLUMN_MAX = 720;
const TEXT_EDGE = listLayout.icon + listLayout.gap;

/**
 * Where an entry sits in a list of one or two columns, filled row by row so the newest stay on
 * top: its cell, and whether a hairline follows it (none under the last row of each column).
 */
function gridCell(index: number, count: number, columns: 1 | 2) {
  const lastRow = count - (columns === 2 && count % 2 === 0 ? 2 : 1);
  return {
    divided: index < lastRow,
    // Each column keeps the page margin on both sides, so its hairlines stop short of the other's text.
    style: columns === 1 ? { width: "100%" } as const
      : index % 2 === 0 ? { width: "50%", paddingRight: listLayout.inset } as const
        : { width: "50%", paddingLeft: listLayout.inset } as const,
  };
}

/**
 * Whether paging the computer's session list can still bring sessions of this project. The list
 * is paged for the whole computer, so its cursor says nothing about one project; the computer's
 * own count of the project's sessions does, once those started after it counted are left out.
 */
function hasEarlierSessions(counted: ProjectGroup | undefined, loaded: SessionSummary[]): boolean {
  // Not among the projects the computer listed: nothing to compare with, so keep offering.
  if (!counted) return true;
  return counted.sessionCount > loaded.filter((session) => session.createdAt <= counted.lastActiveAt).length;
}

interface WorktreeEntryPresentation {
  state: "clean" | "dirty" | "unknown";
  label: string;
  warning: boolean;
}

/** Formats tri-state worktree status cleanly while remaining compatible with older hosts lacking `entry.state`. */
export function worktreeEntryPresentation(
  entry: WorktreeEntry,
  triStateSupported = true,
  locale: Locale = currentLocale(),
): WorktreeEntryPresentation {
  if (entry.state === "unknown") {
    const reason = entry.stateReason;
    return {
      state: "unknown",
      label: reason
        ? pickLocaleText(locale, { zh: `Git 状态未知（已保护）· ${reason}`, en: `Git status unknown (kept) · ${reason}`, ja: `Git 状態不明（保護中）· ${reason}` })
        : pickLocaleText(locale, { zh: "Git 状态未知（已保护）", en: "Git status unknown (kept)", ja: "Git 状態不明（保護中）" }),
      warning: true,
    };
  }
  const parts = [
    entry.dirty ? pickLocaleText(locale, { zh: "有未提交改动", en: "Uncommitted changes", ja: "未コミットの変更あり" }) : null,
    entry.ahead ? pickLocaleText(locale, { zh: `领先 ${entry.ahead} 个提交`, en: entry.ahead === 1 ? "1 commit ahead" : `${entry.ahead} commits ahead`, ja: `${entry.ahead} コミット先行` }) : null,
  ].filter(Boolean);
  if (entry.state === "dirty" || (!entry.state && (entry.dirty || entry.ahead > 0))) {
    return {
      state: "dirty",
      label: parts.join(" · "),
      warning: false,
    };
  }
  return {
    state: "clean",
    label: parts.length ? parts.join(" · ") : triStateSupported ? pickLocaleText(locale, { zh: "工作区干净", en: "Clean", ja: "変更なし" }) : "",
    warning: false,
  };
}

/**
 * Worktrees of this project that no session uses any more: what is still in
 * them, and a way to remove them. Nothing when there are none.
 */
function UnusedWorktrees({ source, sessionCount }: { source: string; sessionCount: number }) {
  const { locale, pick } = useLocale();
  const { listWorktrees, removeWorktree } = useActions();
  const online = useClient((state) => state.status === "online");
  const triStateSupported = useClient((state) => hasHostFeature(state.machine, "worktreeTriState"));
  const [worktrees, setWorktrees] = useState<WorktreeEntry[]>([]);
  const [removing, setRemoving] = useState<string | null>(null);

  const load = () =>
    listWorktrees().then(
      (all) => setWorktrees(all.filter((entry) => entry.source === source && entry.sessions.length === 0)),
      () => {},
    );
  // (Again when a session of the project goes: its worktree may have been kept.)
  useEffect(() => {
    if (online) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, source, sessionCount]);

  if (!worktrees.length) return null;

  const run = (entry: WorktreeEntry, force: boolean) => {
    setRemoving(entry.path);
    removeWorktree(entry.path, force)
      .then(() => haptics.success())
      .catch((reason: unknown) => {
        const code = errorCode(reason);
        if (code === "worktree_unknown") {
          Alert.alert(
            pick({ zh: "无法确认 Git 状态", en: "Couldn't check Git status", ja: "Git 状態を確認できません" }),
            `${entry.stateReason ? `${entry.stateReason}\n` : ""}${pick({ zh: "为防止丢失未提交修改，已保留这个 worktree。确认里面没有需要保留的改动后，可以强制删除。", en: "This worktree was kept so uncommitted changes aren't lost. Once you're sure nothing in it needs keeping, you can force delete it.", ja: "未コミットの変更を失わないよう、この worktree は残してあります。残す必要のある変更がないことを確認したら、強制削除できます。" })}`,
            [
              { text: pick({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
              { text: pick({ zh: "强制删除", en: "Force Delete", ja: "強制削除" }), style: "destructive", onPress: () => run(entry, true) },
            ],
          );
        } else if (code === "dirty") {
          Alert.alert(pick({ zh: "里面还有没保存到别处的工作", en: "It has work not saved anywhere else", ja: "ほかに保存されていない作業があります" }), pick({ zh: "未提交的改动或没合并的提交会一起丢掉，无法恢复。", en: "Uncommitted changes and unmerged commits will be lost for good.", ja: "未コミットの変更や未マージのコミットも失われ、元に戻せません。" }), [
            { text: pick({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
            { text: pick({ zh: "仍然删除", en: "Delete Anyway", ja: "削除する" }), style: "destructive", onPress: () => run(entry, true) },
          ]);
        } else if (code === "busy") {
          Alert.alert(pick({ zh: "还有会话在用这个 worktree", en: "Sessions still use this worktree", ja: "この worktree を使うセッションがあります" }), pick({ zh: "先删除那些会话，再删除它。", en: "Delete those sessions first, then delete it.", ja: "先にそれらのセッションを削除してください。" }));
        } else {
          haptics.error();
          Alert.alert(pick({ zh: "没能删除", en: "Couldn't delete", ja: "削除できませんでした" }), describeActionError(reason));
        }
      })
      .finally(() => {
        setRemoving(null);
        void load();
      });
  };
  const remove = (entry: WorktreeEntry) => {
    const shortBranch = entry.branch.replace(/^linkshell\//, "");
    if (entry.state === "unknown") {
      Alert.alert(
        pick({ zh: `无法确认 worktree「${shortBranch}」的 Git 状态`, en: `Couldn't check Git status of worktree "${shortBranch}"`, ja: `worktree「${shortBranch}」の Git 状態を確認できません` }),
        `${entry.stateReason ? `${entry.stateReason}\n` : ""}${pick({ zh: "可能包含未提交的改动。普通删除不会自动强制清理，确认后再继续。", en: "It may contain uncommitted changes. A normal delete won't force a cleanup; continue only if you're sure.", ja: "未コミットの変更が含まれている可能性があります。通常の削除では強制クリーンアップは行いません。確認のうえ続行してください。" })}`,
        [
          { text: pick({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
          { text: pick({ zh: "尝试删除", en: "Try Delete", ja: "削除を試す" }), style: "destructive", onPress: () => run(entry, false) },
        ],
      );
      return;
    }
    Alert.alert(pick({ zh: `删除 worktree「${shortBranch}」？`, en: `Delete worktree "${shortBranch}"?`, ja: `worktree「${shortBranch}」を削除しますか？` }), pick({ zh: "它的目录和分支会一起删除。", en: "Its folder and branch will be deleted too.", ja: "フォルダとブランチも削除されます。" }), [
      { text: pick({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
      { text: pick({ zh: "删除", en: "Delete", ja: "削除" }), style: "destructive", onPress: () => run(entry, false) },
    ]);
  };

  return (
    <View>
      <SectionHeader title={pick({ zh: "未使用的 worktree", en: "Unused worktrees", ja: "未使用の worktree" })} />
      {worktrees.map((entry, index) => {
        const presentation = worktreeEntryPresentation(entry, triStateSupported, locale);
        return (
          <View key={entry.path} style={{ opacity: removing === entry.path ? 0.4 : 1 }}>
            {index > 0 ? <View style={{ height: StyleSheet.hairlineWidth, marginLeft: TEXT_EDGE, backgroundColor: colors.fill }} /> : null}
            <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap, minHeight: 52, paddingVertical: 10 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
                  <View style={{ width: listLayout.icon, alignItems: "center" }}>
                    <Icon sf="arrow.triangle.branch" md="fork_right" size={17} color={colors.secondaryLabel} />
                  </View>
                  <Text numberOfLines={1} ellipsizeMode="middle" style={[type.callout, { flex: 1, minWidth: 0, color: colors.label }]}>
                    {branchLabel(entry.branch, 48)}
                  </Text>
                </View>
                {presentation.label ? (
                  <Text style={[type.footnote, { paddingLeft: TEXT_EDGE, color: presentation.warning ? colors.waiting : colors.secondaryLabel }]}>
                    {presentation.label}
                  </Text>
                ) : null}
              </View>
              <Pressable
                onPress={() => remove(entry)}
                disabled={removing === entry.path}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: `删除 worktree ${entry.branch}`, en: `Delete worktree ${entry.branch}`, ja: `worktree ${entry.branch} を削除` })}
                // The word ends on the page margin, as the times above do; the target reaches past it.
                hitSlop={{ top: 4, bottom: 4, left: 4, right: listLayout.inset }}
                style={({ pressed }) => ({ minHeight: 44, paddingLeft: 12, justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
              >
                <Text style={[type.subhead, { color: colors.danger }]}>{pick({ zh: "删除", en: "Delete", ja: "削除" })}</Text>
              </Pressable>
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function ProjectDetailScreen() {
  const contentWidth = useContentWidth();
  const { height } = useWindowDimensions();
  const wide = contentWidth >= 768;
  const chrome = useNavChrome();
  const tabInset = useFloatingTabInset();
  const { t, pick, locale } = useLocale();
  const { cwd, computerKey, generated: generatedParam } = useLocalSearchParams<{ cwd: string; computerKey?: string; generated?: string }>();
  const focused = useIsFocused();
  const discovery = useComputerDiscovery();
  const recovering = useConnectionRecovering();
  const displayStatus = useConnectionStatus();
  const { computer } = useConnection();
  const matchingComputer = !computerKey || computerKey === computer.key;
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const hasTarget = !computerKey || listComputers({ saved, live }).some((entry) => entry.key === computerKey);
  const sessionsById = useClient((state) => state.sessions);
  const projects = useClient((state) => state.projects);
  const loaded = useClient((state) => state.sessionsLoaded);
  const status = useClient((state) => state.status);
  const sessionsError = useClient((state) => state.sessionsError);
  const offline = useClient((state) => unreachable(state.status));
  const nextBefore = useClient((state) => state.sessionsNextBefore);
  const { loadMoreSessions, refresh } = useActions();
  const [loadingMore, setLoadingMore] = useState(false);
  const generated = generatedParam === "1";
  const group = useMemo(() => groupProjects(projects, Object.values(sessionsById)).find((project) => sameProjectDirectory(project.cwd, cwd) && project.generated === generated), [projects, sessionsById, cwd, generated]);
  const branch = group?.branch;
  const { terminals } = useTerminals();
  useEffect(() => {
    // Tab stacks stay mounted: a hidden project must not undo a computer selected elsewhere.
    if (focused && computerKey && hasTarget && !matchingComputer) useComputers.getState().select(computerKey);
  }, [computerKey, matchingComputer, hasTarget, focused]);
  // Agent sessions and terminals in this project group (including git-root subfolders), newest first.
  const entries = useMemo(() => {
    const groupSessions = group
      ? group.sessions
      : Object.values(sessionsById).filter((session: SessionSummary) => {
          const source = session.worktree?.source ?? session.cwd;
          const location = projectLocation(source);
          return !session.archived && (generated ? location.generated && sameProjectDirectory(location.key, cwd ?? "") : sameProjectDirectory(source, cwd ?? ""));
        });
    const matchesTerminal = (terminalCwd: string) => {
      const location = projectLocation(terminalCwd);
      if (generated) return location.generated && sameProjectDirectory(location.key, cwd ?? "");
      if (sameProjectDirectory(terminalCwd, cwd ?? "")) return true;
      return group ? group.paths.some((path) => sameProjectDirectory(terminalCwd, path)) : false;
    };
    return [
      ...groupSessions.map((session) => ({ key: session.id, at: session.updatedAt, session })),
      ...terminals
        .filter((terminal) => matchesTerminal(terminal.cwd))
        .map((terminal) => ({ key: `t-${terminal.id}`, at: terminal.activeAt, terminal })),
    ].sort((a, b) => b.at - a.at);
  }, [group, sessionsById, terminals, cwd, generated]);

  // What the computer itself listed, before the sessions loaded here are added to the count.
  const counted = useMemo(() => groupProjects(projects).find((project) => sameProjectDirectory(project.cwd, cwd ?? "") && project.generated === generated), [projects, cwd, generated]);
  const earlier = nextBefore !== undefined && hasEarlierSessions(counted, group?.sessions ?? []);

  const openNew = useCallback(() => router.push({ pathname: "/new", params: generated ? {} : { cwd } }), [cwd, generated]);
  // The label follows the app's language.
  const actions = useMemo<HeaderAction[]>(() => [{ kind: "button", key: NEW_SESSION.key, icon: NEW_SESSION.icon, label: NEW_SESSION.label, onPress: openNew }],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [openNew, locale]);

  // Nothing of the project to list yet: say why under its name, where the list will be.
  const pending: ReactNode = !hasTarget
    ? discovery === "loading" || (discovery === "failed" && recovering) ? <LoadingState label={t("welcome.restoringComputers")} />
      : discovery === "failed" || discovery === "refused" ? <EmptyState icon={{ sf: "wifi.exclamationmark", md: "wifi_off" }} title={t("welcome.cannotLoadComputers")} action={{ title: t("connection.reconnect"), onPress: retryComputerDiscovery }} />
        : <EmptyState icon={{ sf: "laptopcomputer", md: "computer" }} title={pick({ zh: "这台电脑已不在列表中", en: "This computer is no longer listed", ja: "このコンピュータは一覧にありません" })} message={pick({ zh: "连接电脑后，可重新打开它的项目。", en: "Connect to the computer to open its projects again.", ja: "コンピュータに接続すると、プロジェクトを再び開けます。" })} action={{ title: pick({ zh: "查看电脑", en: "Computers", ja: "コンピュータ" }), onPress: () => router.push("/computers") }} />
    : matchingComputer && status === "locked" ? <EmptyState icon={{ sf: "lock", md: "lock" }} title={pick({ zh: "这台电脑需要访问密码", en: "This computer needs its access password", ja: "このコンピュータにはパスワードが必要です" })} action={{ title: pick({ zh: "输入访问密码", en: "Enter Password", ja: "パスワードを入力" }), onPress: () => router.push("/unlock") }} />
      : !matchingComputer || !loaded
        ? matchingComputer && sessionsError && displayStatus !== "connecting" ? <EmptyState icon={{ sf: "exclamationmark.circle", md: "error" }} title={pick({ zh: "未能读取项目", en: "Couldn't load projects", ja: "プロジェクトを読み込めませんでした" })} message={sessionsError} action={{ title: t("common.retry"), onPress: () => void refresh() }} />
          : matchingComputer && unreachable(displayStatus) ? <WaitingForComputer what={pick({ zh: "这个项目的会话", en: "this project's sessions", ja: "このプロジェクトのセッション" })} />
            : <LoadingState label={pick({ zh: "正在读取项目…", en: "Loading projects…", ja: "プロジェクトを読み込み中…" })} />
        : null;
  const ready = pending === null;

  // Two columns only once one can't show the list without scrolling: a short list split in two
  // leaves half the page empty, with the times hanging mid-screen.
  const columns = ready && wide && entries.length > Math.max(1, Math.floor((height - PAGE_CHROME) / ROW_HEIGHT)) ? 2 : 1;

  const rows = useMemo(() => {
    const result: (typeof entries)[] = [];
    if (ready) {
      for (let i = 0; i < entries.length; i += columns) result.push(entries.slice(i, i + columns));
    }
    return result;
  }, [ready, entries, columns]);

  return (
    <>
      {/* The bar keeps the way back and nothing else: the name and the actions are in the page, as on the tabs. */}
      {ready && !chrome.inlineControls ? <HeaderActions actions={actions} /> : null}
      <FlatList
        data={rows}
        keyExtractor={(row) => row[0]!.key}
        renderItem={({ item, index }) => (
          <View style={{ flexDirection: "row" }}>
            {item.map((entry, offset) => {
              const cell = gridCell(index * columns + offset, entries.length, columns);
              const position = cell.divided ? "middle" : "last";
              return (
                <View key={entry.key} style={[cell.style, { minWidth: 0 }]}>
                  {"session" in entry ? (
                    <SessionRow session={entry.session} showProject={false} position={position} />
                  ) : (
                    <TerminalRow terminal={entry.terminal} showProject={false} position={position} />
                  )}
                </View>
              );
            })}
          </View>
        )}
        contentInsetAdjustmentBehavior="automatic"
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{
          // Starts where the Projects tab's list starts, so the title does not jump sideways on push.
          width: "100%", maxWidth: columns === 1 ? COLUMN_MAX : undefined, alignSelf: "flex-start",
          paddingHorizontal: listLayout.inset, paddingTop: 8, paddingBottom: 32 + tabInset,
        }}
        ListHeaderComponent={
          <View style={{ gap: 2, paddingBottom: 12 }}>
            <TabHeading title={group?.name ?? (generated ? "Codex Chats" : baseName(cwd ?? ""))}>
              {ready && chrome.inlineControls ? <TabAction icon={NEW_SESSION.icon} label={NEW_SESSION.label} onPress={openNew} /> : null}
            </TabHeading>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 2 }}>
              {generated ? (
                <Text style={[type.footnote, { flexShrink: 1, color: colors.secondaryLabel }]}>
                  {pick({ zh: "Codex 自动创建的会话目录，按最近活动汇总", en: "Folders Codex created for chats, by recent activity", ja: "Codex が自動作成したセッションフォルダ（最近の活動順）" })}
                </Text>
              ) : (
                <Text selectable numberOfLines={1} ellipsizeMode="middle" style={[type.footnote, { flexShrink: 1, color: colors.tertiaryLabel }]}>
                  {shortPath(cwd ?? "")}
                </Text>
              )}
              {branch ? (
                <View style={{ flexShrink: 1, maxWidth: "100%" }}>
                  <BranchTag branch={branch} font={type.footnote} max={20} />
                </View>
              ) : null}
            </View>
          </View>
        }
        ListEmptyComponent={pending ?? (
          <EmptyState
            icon={{ sf: "bubble.left.and.bubble.right", md: "forum" }}
            title={pick({ zh: "这个项目还没有会话", en: "No sessions in this project yet", ja: "このプロジェクトにはまだセッションがありません" })}
            action={{ title: pick({ zh: "新建会话", en: "New Session", ja: "新規セッション" }), onPress: openNew }}
          />
        )}
        ListFooterComponent={ready ? (
          <>
            {earlier ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: loadingMore || offline, busy: loadingMore }}
                disabled={loadingMore || offline}
                onPress={() => {
                  setLoadingMore(true);
                  void loadMoreSessions().catch((error: unknown) => Alert.alert(pick({ zh: "加载失败", en: "Couldn't load", ja: "読み込みに失敗しました" }), describeActionError(error))).finally(() => setLoadingMore(false));
                }}
                style={({ pressed }) => ({ alignSelf: "center", minHeight: 44, paddingHorizontal: 16, marginTop: 4, justifyContent: "center", opacity: loadingMore || offline ? 0.5 : pressed ? 0.6 : 1 })}
              >
                <Text style={[type.subhead, { color: colors.accent }]}>{loadingMore ? pick({ zh: "正在加载…", en: "Loading…", ja: "読み込み中…" }) : pick({ zh: "加载更早的会话", en: "Load earlier sessions", ja: "以前のセッションを読み込む" })}</Text>
              </Pressable>
            ) : null}
            {!generated ? (
              // Beside a two-column list it continues the first column instead of spanning both.
              <View style={gridCell(0, 1, columns).style}>
                <UnusedWorktrees source={cwd ?? ""} sessionCount={entries.length} />
              </View>
            ) : null}
          </>
        ) : null}
      />
    </>
  );
}
