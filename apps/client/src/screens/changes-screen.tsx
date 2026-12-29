import { router, useLocalSearchParams } from "expo-router";
import { errorCode } from "@/lib/action-error";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import type { Locale, TimelineItem } from "@linkshell/client-core";
import type { GitDiffFileStatus } from "@linkshell/wire";
import { usePageInsets } from "@/components/adaptive-page";
import { AppMenu } from "@/components/app-menu";
import { Button } from "@/components/button";
import { ConnectionBanner } from "@/components/connection-banner";
import { Text, TextInput } from "@/components/fixed-text";
import { Glass } from "@/components/glass";
import { Icon } from "@/components/icon";
import { EmptyState } from "@/components/state-views";
import { DiffView } from "@/components/timeline/tool-call";
import { useActions, useClient, useConnection, useConnectionStatus } from "@/lib/client";
import { applyLineCommentEdit, gitDiffFileToChange } from "@/lib/coding-ux";
import { fileChanges, type FileChange } from "@/lib/describe";
import { baseName, shortPath } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale, type I18nKey } from "@/lib/locale";
import { AnimatedChevron } from "@/lib/motion";
import { DiffStat } from "@/components/diff-stat";
import { colors } from "@/theme/colors";
import { mono, type, radius } from "@/theme/type";

interface DiffReviewComment {
  key: string;
  filePath: string;
  editIndex: number;
  lineIndex: number;
  lineCode: string;
  comment: string;
}

function formatDiffReviewPrompt(comments: DiffReviewComment[], cwd?: string, locale: Locale = "zh"): string {
  if (comments.length === 0) return "";
  const header =
    locale === "en"
      ? "Please update the code based on these inline review comments:"
      : locale === "ja"
        ? "以下の行単位コードレビューのコメントに従って修正してください:"
        : "请根据以下行级代码审查意见修改代码：";
  const lines: string[] = [header];
  const colon = locale === "en" ? ":" : "：";
  for (const item of comments) {
    const rel = relativePath(item.filePath, cwd);
    const snippet = item.lineCode.slice(1).trim();
    lines.push(`\n- **\`${rel}\`**${snippet ? ` (\`${snippet.slice(0, 80)}\`)` : ""}${colon}\n  ${item.comment.trim()}`);
  }
  return lines.join("\n");
}

type DiffSourceMode = "session" | "git";

interface FileEntry {
  path: string;
  added: number;
  removed: number;
  kind: FileChange["kind"];
  gitStatus?: GitDiffFileStatus;
  binary?: boolean;
  edits: FileChange[];
}

const EMPTY_ITEMS: TimelineItem[] = [];
const EMPTY_FILE_ENTRIES: FileEntry[] = [];

function collectSessionEdits(items: readonly TimelineItem[]): FileEntry[] {
  const byPath = new Map<string, FileEntry>();
  for (const item of items) {
    if (item.kind !== "tool" || item.status === "failed") continue;
    for (const change of fileChanges(item.content)) {
      const entry = byPath.get(change.path) ?? { path: change.path, added: 0, removed: 0, kind: change.kind, edits: [] };
      entry.added += change.added;
      entry.removed += change.removed;
      if (change.kind === "delete") entry.kind = "delete";
      entry.edits.push(change);
      byPath.set(change.path, entry);
    }
  }
  return [...byPath.values()];
}

function useItems(id: string, enabled: boolean) {
  return useClient((state) => (enabled ? state.views[id]?.items : undefined)) ?? EMPTY_ITEMS;
}

function relativePath(path: string, cwd?: string): string {
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return shortPath(path);
}

function gitStatusKey(status: GitDiffFileStatus | undefined, kind: FileChange["kind"]): I18nKey | null {
  if (status === "added") return "changes.statusAdded";
  if (status === "deleted") return "changes.statusDeleted";
  if (status === "renamed") return "changes.statusRenamed";
  if (status === "untracked") return "changes.statusUntracked";
  if (status === "modified") return "changes.statusModified";
  if (kind === "add") return "changes.statusAdded";
  if (kind === "delete") return "changes.statusDeleted";
  return null;
}

function FileRow({
  entry,
  first,
  cwd,
  canRevert,
  reverting,
  commentsByKey,
  onSelectLine,
  onRevert,
}: {
  entry: FileEntry;
  first: boolean;
  cwd?: string;
  canRevert: boolean;
  reverting: boolean;
  commentsByKey: Record<string, DiffReviewComment>;
  onSelectLine: (editIndex: number, lineIndex: number, lineText: string) => void;
  onRevert: () => void;
}) {
  const { t, pick } = useLocale();
  const [open, setOpen] = useState(first);
  const badgeKey = gitStatusKey(entry.gitStatus, entry.kind);
  const badgeLabel = badgeKey ? t(badgeKey) : null;
  const fileCommentCount = Object.values(commentsByKey).filter((c) => c.filePath === entry.path).length;
  return (
    <View style={{ borderTopWidth: first ? 0 : 0.5, borderTopColor: colors.separator }}>
      <Pressable
        onPress={() => {
          haptics.selection();
          setOpen((value) => !value);
        }}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 12, paddingHorizontal: 14 }}
      >
        <Icon sf="doc.text" md="description" size={18} color={colors.secondaryLabel} />
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={[type.subhead, { color: colors.label, fontWeight: "600", flexShrink: 1 }]}>
              {baseName(entry.path)}
            </Text>
            {badgeLabel ? (
              <Text
                numberOfLines={1}
                style={[
                  type.caption,
                  {
                    color: entry.kind === "add" ? colors.ok : entry.kind === "delete" ? colors.danger : colors.secondaryLabel,
                    fontWeight: "600",
                    flexShrink: 0,
                  },
                ]}
              >
                {badgeLabel}
              </Text>
            ) : null}
            {fileCommentCount > 0 ? (
              <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.chip, backgroundColor: colors.accentSoft }}>
                <Text numberOfLines={1} style={[type.caption2, { color: colors.accent, fontWeight: "600" }]}>
                  {t("changes.reviewCount", { count: fileCommentCount })}
                </Text>
              </View>
            ) : null}
          </View>
          <Text numberOfLines={1} style={[type.caption, { color: colors.tertiaryLabel }]}>
            {relativePath(entry.path, cwd)}
          </Text>
        </View>
        <Text style={[type.footnote, { fontVariant: ["tabular-nums"], fontWeight: "600", flexShrink: 0 }]}>
          <DiffStat added={entry.added} removed={entry.removed} />
        </Text>
        <AnimatedChevron open={open} size={12} color={colors.tertiaryLabel} />
      </Pressable>
      {open ? (
        <View style={{ paddingHorizontal: 10, paddingBottom: 12, gap: 8 }}>
          {/* Revert lives here, not in the header row: beside the stat and chevron it left the file name no room on a narrow phone. */}
          {canRevert ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("changes.revertFile")}
              disabled={reverting}
              hitSlop={6}
              onPress={onRevert}
              style={({ pressed }) => ({
                alignSelf: "flex-end",
                minHeight: 28,
                justifyContent: "center",
                paddingHorizontal: 12,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: colors.fill,
                opacity: reverting ? 0.45 : pressed ? 0.6 : 1,
              })}
            >
              {reverting ? (
                <ActivityIndicator size="small" color={colors.danger} />
              ) : (
                <Text numberOfLines={1} style={[type.caption, { color: colors.danger, fontWeight: "600" }]}>{t("changes.revertFile")}</Text>
              )}
            </Pressable>
          ) : null}
          {entry.binary ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 6, paddingVertical: 8 }]}>
              {t("changes.binaryFile")}
            </Text>
          ) : (
            entry.edits.map((edit, editIndex) => {
              const lineComments: Record<number, string> = {};
              for (const item of Object.values(commentsByKey)) {
                if (item.filePath === entry.path && item.editIndex === editIndex) {
                  lineComments[item.lineIndex] = item.comment;
                }
              }
              return (
                <View key={editIndex} style={{ gap: 4 }}>
                  {entry.edits.length > 1 ? (
                    <Text style={[type.caption, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>
                      {pick({
                        zh: `第 ${editIndex + 1} 次修改`,
                        en: `Edit #${editIndex + 1}`,
                        ja: `${editIndex + 1} 回目の変更`,
                      })}
                    </Text>
                  ) : null}
                  <DiffView
                    change={edit}
                    maxLines={400}
                    lineComments={lineComments}
                    onPressLine={(lineIndex, lineText) => onSelectLine(editIndex, lineIndex, lineText)}
                  />
                </View>
              );
            })
          )}
        </View>
      ) : null}
    </View>
  );
}

export function ChangesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ChangesContent sessionId={id} />;
}

export function ChangesContent({
  sessionId,
  embedded = false,
  active = true,
}: {
  sessionId: string;
  embedded?: boolean;
  active?: boolean;
}) {
  const { locale, t, pick } = useLocale();
  const insets = usePageInsets();
  const { link } = useConnection();
  const status = useConnectionStatus();
  const online = status === "online";
  const cwd = useClient((state) => state.sessions[sessionId]?.cwd);
  const sessionState = useClient((state) => state.sessions[sessionId]?.state);
  const turnActive = sessionState === "running" || sessionState === "waiting";
  const base = useClient(
    (state) => (state.sessions[sessionId]?.worktree as { branch: string; source: string; base?: string } | undefined)?.base,
  );
  const actions = useActions();

  const [mode, setMode] = useState<DiffSourceMode>("git");
  const [gitFiles, setGitFiles] = useState<FileEntry[]>([]);
  const [gitBranch, setGitBranch] = useState<string | undefined>(undefined);
  const [gitTruncated, setGitTruncated] = useState(false);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitSupported, setGitSupported] = useState(true);
  const [gitPushSupported, setGitPushSupported] = useState(true);
  const [revertingPath, setRevertingPath] = useState<string | null>(null);
  const [wrapUpBusy, setWrapUpBusy] = useState<"commit" | "tests" | null>(null);
  const [commitModalOpen, setCommitModalOpen] = useState(false);
  const [commitMessageDraft, setCommitMessageDraft] = useState("");
  const [commitAndPush, setCommitAndPush] = useState(false);
  const [uncheckedCommitPaths, setUncheckedCommitPaths] = useState<Record<string, boolean>>({});
  const [committingNative, setCommittingNative] = useState(false);
  const [pushingNative, setPushingNative] = useState(false);
  const [gitShipNotice, setGitShipNotice] = useState<string | null>(null);

  const needsSessionEdits = active && (mode === "session" || !gitSupported);
  const items = useItems(sessionId, needsSessionEdits);
  const sessionFiles = useMemo(
    () => (needsSessionEdits ? collectSessionEdits(items) : EMPTY_FILE_ENTRIES),
    [needsSessionEdits, items],
  );

  const diffRequestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      diffRequestSeqRef.current += 1;
    };
  }, []);

  const loadGitDiff = useCallback(async () => {
    if (!cwd || !online) return;
    const seq = ++diffRequestSeqRef.current;
    setGitLoading(true);
    try {
      const res = await link.call("git.diff", { cwd, ...(base ? { base } : {}), includeUntracked: true });
      if (!mountedRef.current || diffRequestSeqRef.current !== seq) return;
      const converted: FileEntry[] = res.files.map((file) => {
        const change = gitDiffFileToChange(file);
        return {
          path: file.path,
          added: file.additions,
          removed: file.deletions,
          kind: change.kind,
          gitStatus: file.status,
          binary: file.binary,
          edits: [change],
        };
      });
      setGitFiles(converted);
      setGitBranch(res.branch);
      setGitTruncated(res.truncated);
      setGitSupported(true);
    } catch (reason) {
      if (!mountedRef.current || diffRequestSeqRef.current !== seq) return;
      // Only a computer that cannot do this at all loses the tab. A timeout or a dropped link
      // falls back to the session's own changes and leaves the tab there to try again.
      if (errorCode(reason) === "host_outdated") setGitSupported(false);
      setMode("session");
    } finally {
      if (mountedRef.current && diffRequestSeqRef.current === seq) {
        setGitLoading(false);
      }
    }
  }, [base, cwd, link, online]);

  useEffect(() => {
    if (active && mode === "git") {
      void loadGitDiff();
    } else {
      diffRequestSeqRef.current += 1;
      setGitLoading(false);
    }
    return () => {
      diffRequestSeqRef.current += 1;
    };
  }, [active, loadGitDiff, mode]);

  // Auto-refresh git diff in persistent sidebars (e.g., iPad split view) when a turn completes.
  const prevTurnRef = useRef<{ sessionId: string; active: boolean } | null>(null);
  useEffect(() => {
    const prev = prevTurnRef.current;
    prevTurnRef.current = { sessionId, active: turnActive };
    if (prev && prev.sessionId === sessionId && prev.active && !turnActive && active && mode === "git" && online && cwd) {
      const timer = setTimeout(() => {
        void loadGitDiff();
      }, 250);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [sessionId, turnActive, active, mode, online, cwd, loadGitDiff]);

  const files = mode === "git" && gitSupported ? gitFiles : sessionFiles;
  const added = files.reduce((sum, file) => sum + file.added, 0);
  const removed = files.reduce((sum, file) => sum + file.removed, 0);

  useEffect(() => {
    setUncheckedCommitPaths({});
    setGitShipNotice(null);
    setGitPushSupported(true);
  }, [cwd]);

  const selectedCommitFiles = useMemo(
    () => gitFiles.filter((file) => !uncheckedCommitPaths[file.path]),
    [gitFiles, uncheckedCommitPaths],
  );
  const allGitCommitSelected =
    gitFiles.length === 0 || selectedCommitFiles.length === gitFiles.length;

  const toggleCommitFilePath = useCallback((filePath: string) => {
    haptics.selection();
    setUncheckedCommitPaths((prev) => {
      const next = { ...prev };
      if (next[filePath]) delete next[filePath];
      else next[filePath] = true;
      return next;
    });
  }, []);

  const openNativeCommitModal = useCallback(() => {
    if (!online || !cwd) return;
    haptics.selection();
    if (mode !== "git" && gitSupported && gitFiles.length === 0) {
      void loadGitDiff();
    }
    setCommitModalOpen(true);
  }, [cwd, gitFiles.length, gitSupported, loadGitDiff, mode, online]);

  const submitNativeCommit = async () => {
    const trimmed = commitMessageDraft.trim();
    if (!trimmed || !cwd || !online || committingNative) return;
    if (gitFiles.length > 0 && selectedCommitFiles.length === 0) return;
    setCommittingNative(true);
    setGitShipNotice(null);
    haptics.medium();
    let committedSha: string | undefined;
    try {
      const commitRes = await link.call(
        "git.commit",
        allGitCommitSelected
          ? { cwd, message: trimmed, stageAll: true }
          : { cwd, message: trimmed, paths: selectedCommitFiles.map((item) => item.path) },
      );
      committedSha = commitRes.sha.slice(0, 7);
      if (commitAndPush) {
        const pushRes = await link.call("git.push", { cwd });
        const target =
          pushRes.remote && pushRes.branch
            ? `${pushRes.remote}/${pushRes.branch}`
            : (pushRes.branch ?? pushRes.remote ?? "");
        setGitShipNotice(
          pick({
            zh: target ? `已提交 ${committedSha} 并推送至 ${target}` : `已提交 ${committedSha} 并推送到远端`,
            en: target ? `Committed ${committedSha} and pushed to ${target}` : `Committed ${committedSha} and pushed`,
            ja: target ? `${committedSha} をコミットして ${target} にプッシュしました` : `${committedSha} をコミットしてプッシュしました`,
          }),
        );
      } else {
        setGitShipNotice(
          pick({
            zh: `已提交 ${committedSha}`,
            en: `Committed ${committedSha}`,
            ja: `${committedSha} をコミットしました`,
          }),
        );
      }
      haptics.success();
      setCommitMessageDraft("");
      setUncheckedCommitPaths({});
      setCommitModalOpen(false);
      await loadGitDiff();
    } catch (error) {
      haptics.error();
      const message = error instanceof Error ? error.message : String(error);
      if (committedSha) {
        if (errorCode(error) === "host_outdated") {
          setGitPushSupported(false);
          setCommitAndPush(false);
        }
        setCommitMessageDraft("");
        setUncheckedCommitPaths({});
        setCommitModalOpen(false);
        setGitShipNotice(
          pick({
            zh: `已提交 ${committedSha}（推送未完成）`,
            en: `Committed ${committedSha} (push failed)`,
            ja: `${committedSha} をコミットしました（プッシュ未完了）`,
          }),
        );
        await loadGitDiff();
        Alert.alert(
          pick({ zh: "已提交，但推送失败", en: "Committed, push failed", ja: "コミット完了・プッシュ失敗" }),
          message,
        );
      } else {
        if (errorCode(error) === "host_outdated") setGitSupported(false);
        Alert.alert(
          pick({ zh: "提交失败", en: "Commit failed", ja: "コミットに失敗しました" }),
          message,
        );
      }
    } finally {
      setCommittingNative(false);
    }
  };

  const runNativePush = async () => {
    if (!cwd || !online || pushingNative || committingNative) return;
    setPushingNative(true);
    setGitShipNotice(null);
    haptics.medium();
    try {
      const pushRes = await link.call("git.push", { cwd });
      const target =
        pushRes.remote && pushRes.branch
          ? `${pushRes.remote}/${pushRes.branch}`
          : (pushRes.branch ?? pushRes.remote ?? "");
      haptics.success();
      setGitShipNotice(
        pick({
          zh: target ? `已推送至 ${target}` : "已推送到远端仓库",
          en: target ? `Pushed to ${target}` : "Pushed to remote",
          ja: target ? `${target} にプッシュしました` : "リモートへプッシュしました",
        }),
      );
      await loadGitDiff();
    } catch (error) {
      haptics.error();
      if (errorCode(error) === "host_outdated") {
        setGitPushSupported(false);
        setCommitAndPush(false);
      }
      Alert.alert(
        pick({ zh: "推送失败", en: "Push failed", ja: "プッシュに失敗しました" }),
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setPushingNative(false);
    }
  };

  const [commentsByKey, setCommentsByKey] = useState<Record<string, DiffReviewComment>>({});
  const [editingTarget, setEditingTarget] = useState<{
    key: string;
    filePath: string;
    editIndex: number;
    lineIndex: number;
    lineCode: string;
  } | null>(null);
  const [draftComment, setDraftComment] = useState("");
  const [sendingReview, setSendingReview] = useState(false);

  const commentList = useMemo(() => Object.values(commentsByKey), [commentsByKey]);

  const openLineEditor = (filePath: string, editIndex: number, lineIndex: number, lineCode: string) => {
    const key = `${filePath}:${editIndex}:${lineIndex}`;
    const existing = commentsByKey[key]?.comment ?? "";
    setEditingTarget({ key, filePath, editIndex, lineIndex, lineCode });
    setDraftComment(existing);
  };

  const saveLineComment = (overrideText?: string) => {
    if (!editingTarget) return;
    const text = typeof overrideText === "string" ? overrideText : draftComment;
    setCommentsByKey((prev) => applyLineCommentEdit(prev, editingTarget, text));
    haptics.success();
    setEditingTarget(null);
    setDraftComment("");
  };

  const confirmRevertFile = (filePath: string) => {
    if (!cwd || !online || revertingPath) return;
    const displayPath = relativePath(filePath, cwd);
    Alert.alert(
      t("changes.revertConfirmTitle"),
      t("changes.revertConfirmBody", { path: displayPath }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("changes.revertFile"),
          style: "destructive",
          onPress: async () => {
            setRevertingPath(filePath);
            haptics.medium();
            try {
              await link.call("git.revertFile", { cwd, path: filePath });
              haptics.success();
              await loadGitDiff();
            } catch (error) {
              haptics.error();
              Alert.alert(
                pick({ zh: "还原失败", en: "Revert failed", ja: "復元に失敗しました" }),
                error instanceof Error ? error.message : String(error),
              );
            } finally {
              setRevertingPath(null);
            }
          },
        },
      ],
    );
  };

  const dispatchWrapUpAction = async (kind: "commit" | "tests") => {
    if (!online || wrapUpBusy) return;
    setWrapUpBusy(kind);
    haptics.medium();
    try {
      const promptText = kind === "commit" ? t("changes.askCommitPrPrompt") : t("changes.askRunTestsPrompt");
      const delivery = await actions.send(sessionId, [{ type: "text", text: promptText }]);
      if (delivery === "failed") {
        Alert.alert(
          pick({ zh: "发送失败", en: "Failed to send", ja: "送信に失敗しました" }),
          pick({ zh: "未能将指令发送给 Agent。", en: "Could not deliver prompt to Agent.", ja: "エージェントに送信できませんでした。" }),
        );
        return;
      }
      haptics.success();
      if (!embedded) router.back();
    } catch (error) {
      Alert.alert(
        pick({ zh: "发送失败", en: "Failed to send", ja: "送信に失敗しました" }),
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setWrapUpBusy(null);
    }
  };

  const submitAllComments = async () => {
    if (!commentList.length || sendingReview) return;
    setSendingReview(true);
    haptics.medium();
    try {
      const promptText = formatDiffReviewPrompt(commentList, cwd, locale);
      const delivery = await actions.send(sessionId, [{ type: "text", text: promptText }]);
      if (delivery === "failed") {
        Alert.alert(
          pick({ zh: "发送失败", en: "Failed to send", ja: "送信に失敗しました" }),
          pick({ zh: "未能将代码批注发送给 Agent。", en: "Could not deliver review comments to Agent.", ja: "コメントを送信できませんでした。" }),
        );
        return;
      }
      haptics.success();
      setCommentsByKey({});
      if (!embedded) router.back();
    } catch (error) {
      Alert.alert(
        pick({ zh: "发送失败", en: "Failed to send", ja: "送信に失敗しました" }),
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setSendingReview(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <ScrollView
        contentInsetAdjustmentBehavior={embedded ? "never" : "automatic"}
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: 16,
          paddingBottom: (commentList.length > 0 ? 96 : 24) + (embedded ? 0 : insets.bottom),
          gap: 12,
        }}
      >
        <ConnectionBanner />
        {/* Mode Switcher: dropdown menu when embedded inside SessionTools (prevents double-layer tabs), single segmented pill standalone. */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          {embedded ? (
            <AppMenu
              title={t("changes.title")}
              shouldOpenOnLongPress={false}
              onOpenMenu={() => haptics.selection()}
              actions={[
                {
                  id: "git",
                  title: t("changes.gitWorkingTree"),
                  state: mode === "git" ? "on" : "off",
                  attributes: { disabled: !gitSupported },
                },
                {
                  id: "session",
                  title: t("changes.sessionEdits"),
                  state: mode === "session" ? "on" : "off",
                },
              ]}
              onPressAction={({ nativeEvent }) => setMode(nativeEvent.event as DiffSourceMode)}
            >
              <View
                accessibilityRole="button"
                accessibilityLabel={mode === "git" ? t("changes.gitWorkingTree") : t("changes.sessionEdits")}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  minHeight: 34,
                  paddingHorizontal: 11,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  backgroundColor: colors.fill,
                }}
              >
                <Icon sf="line.3.horizontal.decrease" md="filter_list" size={13} color={colors.secondaryLabel} />
                <Text numberOfLines={1} style={[type.footnote, { color: colors.label, fontWeight: "600" }]}>
                  {mode === "git" ? t("changes.gitWorkingTree") : t("changes.sessionEdits")}
                </Text>
                <Icon sf="chevron.up.chevron.down" md="unfold_more" size={11} color={colors.tertiaryLabel} />
              </View>
            </AppMenu>
          ) : (
            <View style={{ flexDirection: "row", flexShrink: 1, minWidth: 0, backgroundColor: colors.fill, borderRadius: 999, padding: 3, gap: 2 }}>
              {([
                { key: "git" as const, label: t("changes.gitWorkingTree"), disabled: !gitSupported },
                { key: "session" as const, label: t("changes.sessionEdits"), disabled: false },
              ]).map((tab) => {
                const tabActive = mode === tab.key;
                return (
                  <Pressable
                    key={tab.key}
                    disabled={tab.disabled}
                    accessibilityRole="button"
                    accessibilityState={{ selected: tabActive, disabled: tab.disabled }}
                    onPress={() => {
                      haptics.selection();
                      setMode(tab.key);
                    }}
                    style={{
                      flexShrink: 1,
                      minWidth: 0,
                      paddingHorizontal: 12,
                      paddingVertical: 6,
                      borderRadius: 999,
                      backgroundColor: tabActive ? colors.card : "transparent",
                      opacity: tab.disabled ? 0.45 : 1,
                    }}
                  >
                    <Text numberOfLines={1} style={[type.footnote, { color: tabActive ? colors.label : colors.secondaryLabel, fontWeight: tabActive ? "600" : "500" }]}>
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
          {mode === "git" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("common.refresh")}
              onPress={() => void loadGitDiff()}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                flexShrink: 0,
                borderRadius: 17,
                backgroundColor: colors.fill,
                alignItems: "center",
                justifyContent: "center",
                opacity: pressed ? 0.6 : 1,
              })}
            >
              {gitLoading ? (
                <ActivityIndicator size="small" color={colors.secondaryLabel} />
              ) : (
                <Icon sf="arrow.clockwise" md="refresh" size={15} color={colors.secondaryLabel} />
              )}
            </Pressable>
          ) : null}
        </View>

        {/* 1-Tap Native Git Commit / Push + Optional Agent Wrap-Up Actions Bar */}
        {online && (Boolean(cwd && gitSupported) || files.length > 0 || sessionFiles.length > 0) ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {cwd && gitSupported && (gitFiles.length > 0 || files.length > 0) ? (
              <Button
                title={pick({ zh: "直接提交", en: "Commit", ja: "コミット" })}
                variant="primary"
                size="small"
                icon={{ sf: "checkmark.seal", md: "commit" }}
                disabled={committingNative || pushingNative || wrapUpBusy !== null}
                onPress={openNativeCommitModal}
              />
            ) : null}
            {cwd && gitSupported && gitPushSupported ? (
              <Button
                title={pick({ zh: "推送", en: "Push", ja: "プッシュ" })}
                variant="tonal"
                size="small"
                icon={{ sf: "arrow.up.circle", md: "publish" }}
                busy={pushingNative}
                disabled={committingNative || pushingNative || wrapUpBusy !== null}
                onPress={() => void runNativePush()}
              />
            ) : null}
            {files.length > 0 || sessionFiles.length > 0 ? (
              <>
                <Button
                  title={t("changes.askCommitPr")}
                  variant={cwd && gitSupported ? "tonal" : "primary"}
                  size="small"
                  icon={{ sf: "arrow.triangle.pull", md: "commit" }}
                  busy={wrapUpBusy === "commit"}
                  disabled={wrapUpBusy !== null || committingNative || pushingNative}
                  onPress={() => void dispatchWrapUpAction("commit")}
                />
                <Button
                  title={t("changes.askRunTests")}
                  variant="tonal"
                  size="small"
                  icon={{ sf: "checkmark.circle", md: "fact_check" }}
                  busy={wrapUpBusy === "tests"}
                  disabled={wrapUpBusy !== null || committingNative || pushingNative}
                  onPress={() => void dispatchWrapUpAction("tests")}
                />
              </>
            ) : null}
          </View>
        ) : null}

        {gitShipNotice ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              backgroundColor: colors.accentSoft,
              borderRadius: radius.control,
              borderCurve: "continuous",
              paddingHorizontal: 12,
              paddingVertical: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
              <Icon sf="checkmark.circle.fill" md="check_circle" size={15} color={colors.accent} />
              <Text numberOfLines={2} style={[type.footnote, { color: colors.label, fontWeight: "600", flex: 1 }]}>
                {gitShipNotice}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("common.cancel")}
              hitSlop={8}
              onPress={() => setGitShipNotice(null)}
            >
              <Icon sf="xmark" md="close" size={13} color={colors.secondaryLabel} />
            </Pressable>
          </View>
        ) : null}

        {gitLoading && files.length === 0 ? (
          <View style={{ paddingVertical: 40, alignItems: "center" }}>
            <ActivityIndicator color={colors.secondaryLabel} />
          </View>
        ) : files.length === 0 ? (
          <EmptyState
            icon={{ sf: "doc.text.magnifyingglass", md: "difference" }}
            title={t("changes.title")}
            message={t("changes.empty")}
          />
        ) : (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6, paddingHorizontal: 4 }}>
              <Text style={[type.subhead, { color: colors.secondaryLabel }]}>
                {mode === "git" && gitBranch ? `${gitBranch} · ` : ""}
                {pick({
                  zh: `${files.length} 个文件`,
                  en: `${files.length} file${files.length === 1 ? "" : "s"}`,
                  ja: `${files.length} ファイル`,
                })}
                {added || removed ? " · " : ""}
                <Text style={{ fontWeight: "600" }}>
                  <DiffStat added={added} removed={removed} />
                </Text>
              </Text>
              <Text style={[type.caption, { color: colors.tertiaryLabel }]}>{t("changes.addComment")}</Text>
            </View>
            {mode === "git" && gitTruncated ? (
              <Text style={[type.caption, { color: colors.waiting, paddingHorizontal: 4 }]}>{t("changes.truncated")}</Text>
            ) : null}
            <View style={{ backgroundColor: colors.card, borderRadius: radius.card, borderCurve: "continuous", overflow: "hidden" }}>
              {files.map((entry, index) => (
                <FileRow
                  key={`${mode}:${entry.path}`}
                  entry={entry}
                  first={index === 0}
                  cwd={cwd}
                  canRevert={mode === "git" && online && Boolean(cwd)}
                  reverting={revertingPath === entry.path}
                  commentsByKey={commentsByKey}
                  onSelectLine={(editIndex, lineIndex, lineText) =>
                    openLineEditor(entry.path, editIndex, lineIndex, lineText)
                  }
                  onRevert={() => confirmRevertFile(entry.path)}
                />
              ))}
            </View>
          </>
        )}
      </ScrollView>

      {commentList.length > 0 ? (
        <View style={{ position: "absolute", left: 16, right: 16, bottom: embedded ? 16 : Math.max(20, insets.bottom + 12) }}>
          <Glass style={{ borderRadius: radius.panel, paddingHorizontal: 14, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 10 }}>
            {/* No separate count text: the submit title already carries it, and a third flexible item stacked one character per line at 320pt. */}
            <Icon sf="text.bubble.fill" md="comment" size={16} color={colors.accent} />
            <View style={{ flex: 1 }} />
            <Button
              title={pick({ zh: "清空", en: "Clear", ja: "クリア" })}
              variant="tonal"
              size="small"
              onPress={() => {
                haptics.selection();
                setCommentsByKey({});
              }}
            />
            <Button
              title={t("changes.submitReview", { count: commentList.length })}
              variant="primary"
              size="small"
              busy={sendingReview}
              onPress={() => void submitAllComments()}
            />
          </Glass>
        </View>
      ) : null}

      <Modal
        visible={!!editingTarget}
        transparent
        statusBarTranslucent
        navigationBarTranslucent
        supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
        animationType="fade"
        onRequestClose={() => setEditingTarget(null)}
      >
        <KeyboardAvoidingView
          behavior="padding"
          style={{
            flex: 1,
            backgroundColor: colors.scrim,
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setEditingTarget(null)} />
          <Pressable
            onPress={() => {}}
            style={{
              width: "100%",
              maxWidth: 380,
              backgroundColor: colors.card,
              borderRadius: radius.panel,
              padding: 18,
              gap: 12,
            }}
          >
            <Text style={[type.headline, { color: colors.label }]}>{t("changes.addComment")}</Text>
            {editingTarget ? (
              <View style={{ backgroundColor: colors.code, borderRadius: radius.control, padding: 8 }}>
                <Text numberOfLines={2} style={{ fontFamily: mono, fontSize: 12, color: colors.codeText }}>
                  {editingTarget.lineCode}
                </Text>
              </View>
            ) : null}
            <TextInput
              value={draftComment}
              onChangeText={setDraftComment}
              placeholder={t("changes.commentPlaceholder")}
              placeholderTextColor={colors.placeholder as string}
              multiline
              autoFocus
              style={{
                fontSize: type.subhead.fontSize,
                color: colors.label,
                backgroundColor: colors.fill,
                borderRadius: radius.control,
                paddingHorizontal: 12,
                paddingVertical: 10,
                minHeight: 72,
              }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              {editingTarget && commentsByKey[editingTarget.key] ? (
                <Button
                  title={pick({ zh: "删除批注", en: "Delete", ja: "削除" })}
                  variant="tonal"
                  size="small"
                  onPress={() => saveLineComment("")}
                />
              ) : null}
              <Button title={t("changes.cancelComment")} variant="tonal" size="small" onPress={() => setEditingTarget(null)} />
              <Button title={t("changes.saveComment")} variant="primary" size="small" onPress={() => saveLineComment()} />
            </View>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={commitModalOpen}
        transparent
        statusBarTranslucent
        navigationBarTranslucent
        supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
        animationType="fade"
        onRequestClose={() => {
          if (!committingNative) setCommitModalOpen(false);
        }}
      >
        <KeyboardAvoidingView
          behavior="padding"
          style={{
            flex: 1,
            backgroundColor: colors.scrim,
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              if (!committingNative) setCommitModalOpen(false);
            }}
          />
          <Pressable
            onPress={() => {}}
            style={{
              width: "100%",
              maxWidth: 400,
              backgroundColor: colors.card,
              borderRadius: radius.panel,
              borderCurve: "continuous",
              padding: 18,
              gap: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={[type.headline, { color: colors.label, flex: 1 }]}>
                {pick({ zh: "提交 Git 改动", en: "Commit Changes", ja: "変更をコミット" })}
              </Text>
              {gitBranch ? (
                <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.chip, backgroundColor: colors.fill }}>
                  <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontFamily: mono }]}>
                    {gitBranch}
                  </Text>
                </View>
              ) : null}
            </View>

            <TextInput
              value={commitMessageDraft}
              onChangeText={setCommitMessageDraft}
              placeholder={pick({
                zh: "输入提交说明（直接执行 git commit，零 Token 消耗）",
                en: "Commit message (runs git commit directly)",
                ja: "コミットメッセージを入力",
              })}
              placeholderTextColor={colors.placeholder as string}
              editable={!committingNative}
              multiline
              autoFocus
              style={{
                fontSize: type.subhead.fontSize,
                color: colors.label,
                backgroundColor: colors.fill,
                borderRadius: radius.control,
                borderCurve: "continuous",
                paddingHorizontal: 12,
                paddingVertical: 10,
                minHeight: 72,
              }}
            />

            {gitFiles.length > 1 ? (
              <View style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "600" }]}>
                    {pick({
                      zh: `包含文件（${selectedCommitFiles.length}/${gitFiles.length}）`,
                      en: `Files (${selectedCommitFiles.length}/${gitFiles.length})`,
                      ja: `対象ファイル（${selectedCommitFiles.length}/${gitFiles.length}）`,
                    })}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={committingNative}
                    hitSlop={6}
                    onPress={() => {
                      haptics.selection();
                      if (allGitCommitSelected) {
                        const none: Record<string, boolean> = {};
                        for (const f of gitFiles) none[f.path] = true;
                        setUncheckedCommitPaths(none);
                      } else {
                        setUncheckedCommitPaths({});
                      }
                    }}
                  >
                    <Text style={[type.caption, { color: colors.accent, fontWeight: "600" }]}>
                      {allGitCommitSelected
                        ? pick({ zh: "取消全选", en: "Deselect all", ja: "すべて解除" })
                        : pick({ zh: "全选", en: "Select all", ja: "すべて選択" })}
                    </Text>
                  </Pressable>
                </View>
                <ScrollView
                  style={{ maxHeight: 140, backgroundColor: colors.fill, borderRadius: radius.control }}
                  contentContainerStyle={{ paddingVertical: 4 }}
                >
                  {gitFiles.map((file) => {
                    const checked = !uncheckedCommitPaths[file.path];
                    return (
                      <Pressable
                        key={file.path}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked }}
                        disabled={committingNative}
                        onPress={() => toggleCommitFilePath(file.path)}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                        }}
                      >
                        <Icon
                          sf={checked ? "checkmark.circle.fill" : "circle"}
                          md={checked ? "check_box" : "check_box_outline_blank"}
                          size={16}
                          color={checked ? colors.accent : colors.tertiaryLabel}
                        />
                        <Text numberOfLines={1} style={[type.caption, { color: colors.label, flex: 1 }]}>
                          {relativePath(file.path, cwd)}
                        </Text>
                        <Text style={[type.caption2, { fontVariant: ["tabular-nums"] }]}>
                          <DiffStat added={file.added} removed={file.removed} />
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            {gitPushSupported ? (
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: commitAndPush }}
                disabled={committingNative}
                onPress={() => {
                  haptics.selection();
                  setCommitAndPush((prev) => !prev);
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingVertical: 4,
                }}
              >
                <Icon
                  sf={commitAndPush ? "checkmark.square.fill" : "square"}
                  md={commitAndPush ? "check_box" : "check_box_outline_blank"}
                  size={18}
                  color={commitAndPush ? colors.accent : colors.secondaryLabel}
                />
                <Text style={[type.footnote, { color: colors.label, fontWeight: "500" }]}>
                  {pick({
                    zh: "提交后立即推送到远端 (git push)",
                    en: "Push to remote after commit (git push)",
                    ja: "コミット後にリモートへプッシュ (git push)",
                  })}
                </Text>
              </Pressable>
            ) : null}

            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Button
                title={t("common.cancel")}
                variant="tonal"
                size="small"
                disabled={committingNative}
                onPress={() => setCommitModalOpen(false)}
              />
              <Button
                title={
                  commitAndPush
                    ? pick({ zh: "提交并推送", en: "Commit & Push", ja: "コミット＆プッシュ" })
                    : pick({ zh: "提交", en: "Commit", ja: "コミット" })
                }
                variant="primary"
                size="small"
                busy={committingNative}
                disabled={
                  committingNative ||
                  !commitMessageDraft.trim() ||
                  (gitFiles.length > 0 && selectedCommitFiles.length === 0)
                }
                onPress={() => void submitNativeCommit()}
              />
            </View>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}
