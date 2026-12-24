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
  const [revertingPath, setRevertingPath] = useState<string | null>(null);
  const [wrapUpBusy, setWrapUpBusy] = useState<"commit" | "tests" | null>(null);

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

        {/* 1-Tap Wrap-Up Actions Bar */}
        {online && (files.length > 0 || sessionFiles.length > 0) ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button
              title={t("changes.askCommitPr")}
              variant="primary"
              size="small"
              icon={{ sf: "arrow.triangle.pull", md: "commit" }}
              busy={wrapUpBusy === "commit"}
              disabled={wrapUpBusy !== null}
              onPress={() => void dispatchWrapUpAction("commit")}
            />
            <Button
              title={t("changes.askRunTests")}
              variant="tonal"
              size="small"
              icon={{ sf: "checkmark.circle", md: "fact_check" }}
              busy={wrapUpBusy === "tests"}
              disabled={wrapUpBusy !== null}
              onPress={() => void dispatchWrapUpAction("tests")}
            />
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
    </View>
  );
}
