import { router, useLocalSearchParams } from "expo-router";
import { errorCode } from "@/lib/action-error";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, StyleSheet, useColorScheme, View, type ColorValue } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { unchangedTimelinePrefix, type Locale, type TimelineItem } from "@linkshell/client-core";
import type { GitDiffFileStatus } from "@linkshell/wire";
import { usePageInsets } from "@/components/adaptive-page";
import { AppMenu, OwnedFloatingMenu, type FloatingMenuHandle } from "@/components/app-menu";
import { BranchTag } from "@/components/branch-tag";
import { Button } from "@/components/button";
import { ConnectionBanner } from "@/components/connection-banner";
import { Text, TextInput } from "@/components/fixed-text";
import { Glass } from "@/components/glass";
import { Icon } from "@/components/icon";
import { ScopeControl } from "@/components/list-controls";
import { PressableFeedback, PressedWash } from "@/components/pressable-feedback";
import { Segmented } from "@/components/segmented";
import { EmptyState, LoadingState } from "@/components/state-views";
import { DiffView } from "@/components/timeline/tool-call";
import { useActions, useClient, useConnection, useConnectionStatus } from "@/lib/client";
import { applyLineCommentEdit, gitDiffFileToChange } from "@/lib/coding-ux";
import { fileChanges, type FileChange } from "@/lib/describe";
import { baseName, shortPath } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale, type I18nKey } from "@/lib/locale";
import { AnimatedChevron } from "@/lib/motion";
import { DiffStatLabel } from "@/components/diff-stat";
import brandColors from "@/theme/brand-colors.json";
import { colors } from "@/theme/colors";
import { listLayout, mono, type, radius } from "@/theme/type";
import { fileGlyph } from "./files-screen";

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
  const select = useMemo(() => {
    let previous = EMPTY_ITEMS;
    let relevant = previous;
    return (items: TimelineItem[]) => {
      if (items === previous) return relevant;
      const n = items.length;
      const tail = items[n - 1];
      if (previous.length !== n || !tail || (tail.kind !== "agent" && tail.kind !== "thought") ||
          previous[n - 1]?.kind !== tail.kind || !unchangedTimelinePrefix(previous, items, n - 1)) relevant = items;
      previous = items;
      return relevant;
    };
  }, []);
  return useClient((state) => select((enabled && state.views[id]?.items) || EMPTY_ITEMS));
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

/** A changed file's lines shown at most; the rest is said under them. */
const MAX_DIFF_LINES = 400;
/** What one character of the diff's 12 pt monospace advances, and the padding each side of a line. */
const DIFF_ADVANCE = 7.23;
const DIFF_PADDING = 10;
const EDGE_FADE = 24;

/** The widest line in columns; a CJK character takes most of two. */
function widestLine(lines: readonly string[]): number {
  let widest = 0;
  for (const line of lines.slice(0, MAX_DIFF_LINES)) {
    let columns = 2;
    const end = Math.min(line.length, 400);
    for (let index = 1; index < end; index++) columns += line.charCodeAt(index) > 0x2e7f ? 1.7 : 1;
    if (columns > widest) widest = columns;
  }
  return widest;
}

/**
 * One edit's diff. Long lines scroll sideways inside the block; where they run past its right
 * edge they fade out instead of being cut through a character, which is what says there is more.
 * The fade is laid over the shared diff from here, so it cannot follow the scroll: it is only as
 * wide as two characters and a line's end still reads through it.
 */
function DiffBlock({
  change,
  lineComments,
  onPressLine,
}: {
  change: FileChange;
  lineComments: Record<number, string>;
  onPressLine: (lineIndex: number, lineText: string) => void;
}) {
  const dark = useColorScheme() === "dark";
  const [width, setWidth] = useState(0);
  const widest = useMemo(() => widestLine(change.lines), [change.lines]);
  const overflows = width > 0 && DIFF_PADDING * 2 + widest * DIFF_ADVANCE > width + 4;
  // An SVG stop needs a plain colour: the code surface's own, for this appearance.
  const surface = brandColors.code[dark ? 1 : 0];
  return (
    <View
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.width);
        setWidth((current) => (current === next ? current : next));
      }}
    >
      <DiffView change={change} maxLines={MAX_DIFF_LINES} lineComments={lineComments} onPressLine={onPressLine} />
      {overflows ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            right: 0,
            width: EDGE_FADE,
            borderTopRightRadius: radius.control,
            borderBottomRightRadius: radius.control,
            borderCurve: "continuous",
            overflow: "hidden",
          }}
        >
          <Svg width="100%" height="100%">
            <Defs>
              <LinearGradient id="diff-edge" x1="0" y1="0" x2="1" y2="0">
                <Stop offset="0" stopColor={surface} stopOpacity={0} />
                <Stop offset="1" stopColor={surface} stopOpacity={1} />
              </LinearGradient>
            </Defs>
            <Rect width="100%" height="100%" fill="url(#diff-edge)" />
          </Svg>
        </View>
      ) : null}
    </View>
  );
}

const FileRow = memo(function FileRow({
  entry,
  first,
  last,
  cwd,
  surface,
  canRevert,
  reverting,
  commentsByKey,
  onSelectLine,
  onRevert,
}: {
  entry: FileEntry;
  first: boolean;
  last: boolean;
  cwd?: string;
  /** What the list is drawn on, for the row lifted by its menu. */
  surface: ColorValue;
  canRevert: boolean;
  reverting: boolean;
  commentsByKey: Record<string, DiffReviewComment>;
  onSelectLine: (path: string, editIndex: number, lineIndex: number, lineText: string) => void;
  onRevert: (path: string) => void;
}) {
  const { t, pick } = useLocale();
  const menu = useRef<FloatingMenuHandle>(null);
  const [open, setOpen] = useState(first);
  const name = baseName(entry.path);
  const relative = relativePath(entry.path, cwd);
  const cut = Math.max(relative.lastIndexOf("/"), relative.lastIndexOf("\\"));
  // The name is on the line above: the second line says only where the file is.
  const directory = cut > 0 ? relative.slice(0, cut) : "";
  const statusKey = gitStatusKey(entry.gitStatus, entry.kind);
  // Nearly every file in a diff is "modified": only what differs from that is worth a word.
  const status = statusKey && statusKey !== "changes.statusModified" ? t(statusKey) : "";
  const commentCount = Object.values(commentsByKey).filter((c) => c.filePath === entry.path).length;
  const header = (
    <PressableFeedback
      onPress={() => {
        haptics.selection();
        setOpen((value) => !value);
      }}
      onLongPress={canRevert ? () => menu.current?.open() : undefined}
      disabled={reverting}
      accessibilityRole="button"
      accessibilityState={{ expanded: open, busy: reverting }}
      accessibilityLabel={[
        name,
        status,
        directory,
        commentCount ? t("changes.reviewCount", { count: commentCount }) : "",
      ].filter(Boolean).join(pick({ zh: "，", en: ", ", ja: "、" }))}
      accessibilityActions={canRevert ? [{ name: "revert", label: t("changes.revertFile") }] : undefined}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "revert") onRevert(entry.path);
      }}
    >
      {({ pressed }) => (
        <View style={{ minHeight: 52, justifyContent: "center", paddingVertical: 10, gap: 3, opacity: reverting ? 0.45 : 1 }}>
          <PressedWash pressed={pressed} />
          <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
            <View style={{ width: listLayout.icon, alignItems: "center" }}>
              <Icon {...fileGlyph(name)} size={18} color={colors.secondaryLabel} />
            </View>
            <Text numberOfLines={1} ellipsizeMode="middle" style={[type.subhead, { flex: 1, minWidth: 0, color: colors.label, fontWeight: "600" }]}>
              {name}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
              {commentCount > 0 ? (
                // Comments waiting to be sent are something to act on, so they take the accent; no chip.
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                  <Icon sf="text.bubble" md="comment" size={13} color={colors.accent} />
                  <Text style={[type.footnote, { color: colors.accent, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>{commentCount}</Text>
                </View>
              ) : null}
              <DiffStatLabel added={entry.added} removed={entry.removed} />
              {reverting ? (
                <ActivityIndicator size="small" color={colors.secondaryLabel} />
              ) : (
                <AnimatedChevron open={open} size={12} color={colors.quaternaryLabel} />
              )}
            </View>
          </View>
          {status || directory ? (
            <Text numberOfLines={1} ellipsizeMode="middle" style={[type.footnote, { paddingLeft: listLayout.icon + listLayout.gap, color: colors.tertiaryLabel }]}>
              {status ? <Text style={{ color: colors.secondaryLabel, fontWeight: "500" }}>{status}</Text> : null}
              {status && directory ? <Text style={{ color: colors.quaternaryLabel }}>{" · "}</Text> : null}
              {directory}
            </Text>
          ) : null}
        </View>
      )}
    </PressableFeedback>
  );
  return (
    <View>
      {canRevert ? (
        // Discarding a file's changes is rare and cannot be undone: it is in the row's own menu
        // (held down, as a file's rename and delete are), not a red button under every file.
        <OwnedFloatingMenu
          handle={menu}
          previewBackground={surface}
          title={relative}
          actions={[{ id: "revert", title: t("changes.revertFile"), image: "arrow.uturn.backward", attributes: { destructive: true } }]}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "revert") onRevert(entry.path);
          }}
        >
          {header}
        </OwnedFloatingMenu>
      ) : header}
      {open ? (
        <View style={{ paddingBottom: 12, gap: 8 }}>
          {entry.binary ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, paddingLeft: listLayout.icon + listLayout.gap }]}>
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
                    <Text style={[type.caption, { color: colors.secondaryLabel }]}>
                      {pick({
                        zh: `第 ${editIndex + 1} 次修改`,
                        en: `Edit #${editIndex + 1}`,
                        ja: `${editIndex + 1} 回目の変更`,
                      })}
                    </Text>
                  ) : null}
                  <DiffBlock
                    change={edit}
                    lineComments={lineComments}
                    onPressLine={(lineIndex, lineText) => onSelectLine(entry.path, editIndex, lineIndex, lineText)}
                  />
                </View>
              );
            })
          )}
        </View>
      ) : null}
      {last ? null : (
        <View style={{ position: "absolute", left: listLayout.icon + listLayout.gap, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
      )}
    </View>
  );
});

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

  const openLineEditor = useCallback((filePath: string, editIndex: number, lineIndex: number, lineCode: string) => {
    const key = `${filePath}:${editIndex}:${lineIndex}`;
    const existing = commentsByKey[key]?.comment ?? "";
    setEditingTarget({ key, filePath, editIndex, lineIndex, lineCode });
    setDraftComment(existing);
  }, [commentsByKey]);

  const saveLineComment = (overrideText?: string) => {
    if (!editingTarget) return;
    const text = typeof overrideText === "string" ? overrideText : draftComment;
    setCommentsByKey((prev) => applyLineCommentEdit(prev, editingTarget, text));
    haptics.success();
    setEditingTarget(null);
    setDraftComment("");
  };

  const confirmRevertFile = useCallback((filePath: string) => {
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
  }, [cwd, online, revertingPath, t, link, loadGitDiff, pick]);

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

  const surface = embedded ? colors.plain : colors.background;
  const sourceLabel = mode === "git" && gitSupported ? t("changes.gitWorkingTree") : t("changes.sessionEdits");
  const reviewing = commentList.length > 0;
  const working = committingNative || pushingNative || wrapUpBusy !== null;

  // One action is a button: committing when there is something to commit, else what comes next.
  // Everything else is in the menu beside it, so the row is the same height at any width.
  const canCommit = online && Boolean(cwd && gitSupported) && (gitFiles.length > 0 || files.length > 0);
  const canPush = online && Boolean(cwd && gitSupported) && gitPushSupported;
  const canAsk = online && (files.length > 0 || sessionFiles.length > 0);
  const primary: "commit" | "ask" | "push" | null = canCommit ? "commit" : canAsk ? "ask" : canPush ? "push" : null;
  const menuActions = [
    ...(canPush && primary !== "push" ? [{ id: "push", title: pick({ zh: "推送", en: "Push", ja: "プッシュ" }), image: "arrow.up" }] : []),
    ...(canAsk && primary !== "ask" ? [{ id: "ask", title: t("changes.askCommitPr"), image: "arrow.triangle.pull" }] : []),
    ...(canAsk ? [{ id: "tests", title: t("changes.askRunTests"), image: "checkmark.circle" }] : []),
    ...(online && mode === "git" && gitSupported ? [{ id: "refresh", title: t("common.refresh"), image: "arrow.clockwise" }] : []),
  ].map((action) => ({ ...action, attributes: { disabled: working && action.id !== "refresh" } }));
  const runMenuAction = (id: string) => {
    if (id === "push") void runNativePush();
    else if (id === "ask") void dispatchWrapUpAction("commit");
    else if (id === "tests") void dispatchWrapUpAction("tests");
    else if (id === "refresh") void loadGitDiff();
  };
  // Work started from the menu has no button of its own to spin.
  const quietBusy =
    (gitLoading && files.length > 0) ||
    (pushingNative && primary !== "push") ||
    wrapUpBusy === "tests" ||
    (wrapUpBusy === "commit" && primary !== "ask");
  const actionBar = primary || menuActions.length > 0 ? (
    <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, marginRight: menuActions.length > 0 ? -(44 - MORE_GLYPH) / 2 : 0 }}>
      {quietBusy ? <ActivityIndicator size="small" color={colors.secondaryLabel} style={{ marginRight: 10 }} /> : null}
      {primary === "commit" ? (
        <Button
          title={pick({ zh: "提交", en: "Commit", ja: "コミット" })}
          // With comments waiting, sending them is the next step: the bar below holds the one filled button.
          variant={reviewing ? "tonal" : "primary"}
          size="small"
          disabled={working}
          onPress={openNativeCommitModal}
        />
      ) : primary === "ask" ? (
        <Button
          title={t("changes.askCommitPr")}
          variant={reviewing ? "tonal" : "primary"}
          size="small"
          busy={wrapUpBusy === "commit"}
          disabled={working}
          onPress={() => void dispatchWrapUpAction("commit")}
        />
      ) : primary === "push" ? (
        <Button
          title={pick({ zh: "推送", en: "Push", ja: "プッシュ" })}
          variant="tonal"
          size="small"
          busy={pushingNative}
          disabled={working}
          onPress={() => void runNativePush()}
        />
      ) : null}
      {menuActions.length > 0 ? (
        <AppMenu
          shouldOpenOnLongPress={false}
          onOpenMenu={() => haptics.selection()}
          actions={menuActions}
          onPressAction={({ nativeEvent }) => runMenuAction(nativeEvent.event)}
        >
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "更多操作", en: "More actions", ja: "その他の操作" })}
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon sf="ellipsis" md="more_horiz" size={MORE_GLYPH} color={colors.secondaryLabel} />
          </View>
        </AppMenu>
      ) : null}
    </View>
  ) : null;

  const branch = mode === "git" && gitSupported ? gitBranch : undefined;
  const summary = branch || files.length > 0 ? (
    // The branch, how many files and the total wrap as words do: a long branch name takes its own line.
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 2 }}>
      {branch ? <BranchTag branch={branch} font={type.footnote} max={24} /> : null}
      {files.length > 0 ? (
        <Text numberOfLines={1} style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
          {pick({
            zh: `${files.length} 个文件`,
            en: `${files.length} file${files.length === 1 ? "" : "s"}`,
            ja: `${files.length} ファイル`,
          })}
        </Text>
      ) : null}
      <DiffStatLabel added={added} removed={removed} />
    </View>
  ) : null;

  const sourceMenu = gitSupported ? (
    <AppMenu
      title={t("changes.title")}
      shouldOpenOnLongPress={false}
      onOpenMenu={() => haptics.selection()}
      actions={[
        { id: "git", title: t("changes.gitWorkingTree"), state: mode === "git" ? "on" : "off" },
        { id: "session", title: t("changes.sessionEdits"), state: mode === "session" ? "on" : "off" },
      ]}
      onPressAction={({ nativeEvent }) => setMode(nativeEvent.event as DiffSourceMode)}
    >
      <View accessible accessibilityRole="button" accessibilityLabel={sourceLabel} style={{ minHeight: 44, justifyContent: "center" }}>
        <ScopeControl label={sourceLabel} />
      </View>
    </AppMenu>
  ) : null;

  return (
    <View style={{ flex: 1, backgroundColor: surface }}>
      <ScrollView
        contentInsetAdjustmentBehavior={embedded ? "never" : "automatic"}
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: listLayout.inset,
          paddingTop: embedded ? 4 : 8,
          paddingBottom: (reviewing ? 96 : 24) + (embedded ? 0 : insets.bottom),
        }}
      >
        <ConnectionBanner />
        {/* Under the pane's own tabs a second strip of tabs would be one too many: the source is a menu there. */}
        {embedded ? (
          sourceMenu || summary || actionBar ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}>
              {sourceMenu ? <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>{sourceMenu}</View> : summary ?? <View style={{ flex: 1 }} />}
              {actionBar}
            </View>
          ) : null
        ) : (
          <>
            {gitSupported ? (
              <View style={{ paddingBottom: 8 }}>
                <Segmented
                  label={t("changes.title")}
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: "git" as const, label: t("changes.gitWorkingTree") },
                    { value: "session" as const, label: t("changes.sessionEdits") },
                  ]}
                />
              </View>
            ) : null}
            {summary || actionBar ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}>
                <View style={{ flex: 1, minWidth: 0 }}>{summary}</View>
                {actionBar}
              </View>
            ) : null}
          </>
        )}
        {embedded && sourceMenu && summary ? <View style={{ flexDirection: "row", paddingBottom: 6 }}>{summary}</View> : null}

        {gitShipNotice ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              marginVertical: 6,
              minHeight: 44,
              paddingLeft: 12,
              backgroundColor: colors.fill,
              borderRadius: radius.control,
              borderCurve: "continuous",
            }}
          >
            <Icon sf="checkmark.circle.fill" md="check_circle" size={16} color={colors.ok} />
            <Text accessibilityLiveRegion="polite" numberOfLines={2} style={[type.footnote, { flex: 1, color: colors.label, fontWeight: "500", paddingVertical: 6 }]}>
              {gitShipNotice}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("common.close")}
              onPress={() => setGitShipNotice(null)}
              style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
            >
              <Icon sf="xmark" md="close" size={13} color={colors.secondaryLabel} weight="semibold" />
            </Pressable>
          </View>
        ) : null}

        {gitLoading && files.length === 0 ? (
          <LoadingState />
        ) : files.length === 0 ? (
          <EmptyState
            icon={{ sf: "doc.text.magnifyingglass", md: "difference" }}
            title={t("changes.title")}
            message={t("changes.empty")}
          />
        ) : (
          <>
            {mode === "git" && gitTruncated ? (
              // A fact about the list, not something waiting for an answer: no amber.
              <Text style={[type.footnote, { color: colors.secondaryLabel, paddingBottom: 4 }]}>{t("changes.truncated")}</Text>
            ) : null}
            {reviewing ? null : (
              // Said as a sentence so it cannot be taken for a button; gone once a comment shows how it works.
              <Text style={[type.footnote, { color: colors.secondaryLabel, paddingBottom: 4 }]}>
                {pick({ zh: "点按代码行可以添加批注，再一起发给 Agent。", en: "Tap a line to comment, then send the comments to the agent together.", ja: "行をタップしてコメントを付け、まとめて Agent に送れます。" })}
              </Text>
            )}
            <View>
              {files.map((entry, index) => (
                <FileRow
                  key={`${mode}:${entry.path}`}
                  entry={entry}
                  first={index === 0}
                  last={index === files.length - 1}
                  cwd={cwd}
                  surface={surface}
                  canRevert={mode === "git" && online && Boolean(cwd)}
                  reverting={revertingPath === entry.path}
                  commentsByKey={commentsByKey}
                  onSelectLine={openLineEditor}
                  onRevert={confirmRevertFile}
                />
              ))}
            </View>
          </>
        )}
      </ScrollView>

      {reviewing ? (
        <View style={{ position: "absolute", left: listLayout.inset, right: listLayout.inset, bottom: embedded ? 16 : Math.max(20, insets.bottom + 12) }}>
          <Glass style={{ borderRadius: radius.panel, paddingLeft: 16, paddingRight: 10, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 6 }}>
            {/* No separate count text: the submit title already carries it, and a third flexible item stacked one character per line at 320pt. */}
            <Icon sf="text.bubble" md="comment" size={17} color={colors.accent} />
            <View style={{ flex: 1 }} />
            <Button
              title={pick({ zh: "清空", en: "Clear", ja: "クリア" })}
              variant="plain"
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
        <KeyboardAvoidingView behavior="padding" style={dialogBackdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setEditingTarget(null)} />
          <Pressable onPress={() => {}} style={[dialogCard, { maxWidth: 380 }]}>
            <Text accessibilityRole="header" style={[type.headline, { color: colors.label }]}>{t("changes.addComment")}</Text>
            {editingTarget ? (
              <View style={{ backgroundColor: colors.code, borderRadius: radius.control, borderCurve: "continuous", paddingHorizontal: 10, paddingVertical: 8 }}>
                <Text numberOfLines={2} style={{ fontFamily: mono, fontSize: 12, lineHeight: 18, color: colors.codeText }}>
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
              style={dialogField}
            />
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
              {editingTarget && commentsByKey[editingTarget.key] ? (
                <Button
                  title={pick({ zh: "删除批注", en: "Delete", ja: "削除" })}
                  variant="destructive"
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
        <KeyboardAvoidingView behavior="padding" style={dialogBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              if (!committingNative) setCommitModalOpen(false);
            }}
          />
          <Pressable onPress={() => {}} style={[dialogCard, { maxWidth: 400 }]}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text accessibilityRole="header" style={[type.headline, { color: colors.label, flex: 1 }]}>
                {pick({ zh: "提交 Git 改动", en: "Commit Changes", ja: "変更をコミット" })}
              </Text>
              {gitBranch ? (
                <View style={{ flexShrink: 1, maxWidth: "50%" }}>
                  <BranchTag branch={gitBranch} font={type.footnote} max={20} />
                </View>
              ) : null}
            </View>

            <TextInput
              value={commitMessageDraft}
              onChangeText={setCommitMessageDraft}
              placeholder={pick({ zh: "输入提交说明", en: "Commit message", ja: "コミットメッセージを入力" })}
              placeholderTextColor={colors.placeholder as string}
              editable={!committingNative}
              multiline
              autoFocus
              style={dialogField}
            />

            {gitFiles.length > 1 ? (
              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "500", fontVariant: ["tabular-nums"] }]}>
                    {pick({
                      zh: `包含文件（${selectedCommitFiles.length}/${gitFiles.length}）`,
                      en: `Files (${selectedCommitFiles.length}/${gitFiles.length})`,
                      ja: `対象ファイル（${selectedCommitFiles.length}/${gitFiles.length}）`,
                    })}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={committingNative}
                    hitSlop={{ top: 13, bottom: 13, left: 12, right: 12 }}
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
                    style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                  >
                    <Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>
                      {allGitCommitSelected
                        ? pick({ zh: "取消全选", en: "Deselect all", ja: "すべて解除" })
                        : pick({ zh: "全选", en: "Select all", ja: "すべて選択" })}
                    </Text>
                  </Pressable>
                </View>
                <ScrollView
                  style={{ maxHeight: 176, backgroundColor: colors.fill, borderRadius: radius.control, borderCurve: "continuous" }}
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
                        style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingHorizontal: 12 }}
                      >
                        <Check checked={checked} />
                        <Text numberOfLines={1} ellipsizeMode="middle" style={[type.footnote, { color: colors.label, flex: 1 }]}>
                          {relativePath(file.path, cwd)}
                        </Text>
                        <DiffStatLabel added={file.added} removed={file.removed} />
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
                style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44 }}
              >
                <Check checked={commitAndPush} />
                <Text style={[type.subhead, { color: colors.label, flex: 1 }]}>
                  {pick({ zh: "提交后推送到远端", en: "Push to the remote after committing", ja: "コミット後にリモートへプッシュ" })}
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

/** The trailing menu's glyph: in a 44 pt target, its edge on the page margin. */
const MORE_GLYPH = 19;

/** One tick mark for every choice in the commit dialog: a file to include, and pushing afterwards. */
function Check({ checked }: { checked: boolean }) {
  return (
    <Icon
      sf={checked ? "checkmark.circle.fill" : "circle"}
      md={checked ? "check_circle" : "radio_button_unchecked"}
      size={19}
      color={checked ? colors.accent : colors.secondaryLabel}
    />
  );
}

const dialogBackdrop = { flex: 1, backgroundColor: colors.scrim, alignItems: "center", justifyContent: "center", padding: listLayout.inset } as const;

const dialogCard = {
  width: "100%",
  backgroundColor: colors.card,
  borderRadius: radius.panel,
  borderCurve: "continuous",
  padding: listLayout.inset,
  gap: 12,
} as const;

const dialogField = {
  ...type.subhead,
  color: colors.label,
  backgroundColor: colors.fill,
  borderRadius: radius.control,
  borderCurve: "continuous",
  paddingHorizontal: 12,
  paddingVertical: 10,
  minHeight: 72,
} as const;
