import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  formatActionError,
  hasHostFeature,
  isFeatureUnsupportedError,
  type Locale,
  type SessionView,
} from "@linkshell/client-core";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type {
  GitDiffFile,
  GitDiffFileStatus,
  SessionSummary,
  ToolCallContent,
} from "@linkshell/wire";
import { DesktopIcon } from "../../icons";
import {
  AutoGrowTextarea,
  Badge,
  Button,
  CopyButton,
  Disclosure,
  EmptyState,
  IconButton,
  Input,
  Skeleton,
  useDialogs,
} from "../../primitives";
import type { Connection } from "../../core/connections";
import {
  changeLines,
  computeHunksInlineDiffs,
  diffLines,
  diffReviewSessionKey,
  diffReviewStore,
  diffStat,
  formatDiffReviewPrompt,
  hunks,
  normalizeReviewPath,
  overlayInlineDiffOnTokens,
  splitDiffDisplayPath,
  useDiffReviews,
  type DiffLine,
  type DiffReviewComment,
  type InlineDiffRange,
} from "../../core/line-diff";
import {
  grammarForPath,
  useHighlight,
  type HighlightToken,
} from "../../core/markdown-shiki";
import {
  buildCompactChangeTree,
  FileExtBadge,
  formatCompactStat,
  type CompactTreeNode,
} from "./file-ext-badge";
import { useInspectorI18n } from "./i18n-inspector";
import type { InspectorSessionActions } from "./use-inspector-connection";

type ChangesSourceMode = "session" | "git";
type DiffLayoutMode = "unified" | "split";

export interface ChangesStatsSummary {
  files: number;
  added: number;
  removed: number;
}

interface UnifiedChangeEntry {
  key: string;
  /** Raw path as reported by session tool call or git.diff (preserved for git.revertFile / open-file RPCs). */
  rawPath: string;
  /** Repo-relative display path normalized against session `cwd`. */
  path: string;
  rawOldPath?: string;
  oldPath?: string;
  status: GitDiffFileStatus;
  lines: DiffLine[];
  added: number;
  removed: number;
  binary?: boolean;
  canRevert: boolean;
  oldNoEol?: boolean;
  newNoEol?: boolean;
  oldLineCount?: number;
  newLineCount?: number;
}

/**
 * Strips the session `cwd` prefix (POSIX `/` or Windows `\`) so diff trees and card headers
 * show clean repo-relative paths while preserving raw paths for host RPCs.
 */
export const toRepoRelativePath = normalizeReviewPath;

type DiffChangeContent = Extract<ToolCallContent, { type: "diff" | "patch" }>;

interface SessionDiffPart {
  path: string;
  change: DiffChangeContent;
}

interface DiffPartsSnapshot {
  parts: SessionDiffPart[];
  signature: string;
}

const NO_DIFF_PARTS: DiffPartsSnapshot = { parts: [], signature: "" };

// Timeline items are immutable (an update replaces the row) and a published
// `items` array is never written again, so both can key a cache. The signature
// selector runs on every client-store update, whatever tab is showing.
const itemDiffPartsCache = new WeakMap<object, DiffPartsSnapshot>();
const viewDiffPartsCache = new WeakMap<object, DiffPartsSnapshot>();

function itemDiffParts(item: SessionView["items"][number]): DiffPartsSnapshot {
  if (item.kind !== "tool" || !item.content?.length) return NO_DIFF_PARTS;
  const cached = itemDiffPartsCache.get(item);
  if (cached) return cached;
  const parts: SessionDiffPart[] = [];
  let signature = "";
  for (const part of item.content) {
    if (part.type !== "diff" && part.type !== "patch") continue;
    const path =
      (part.type === "patch" && part.movePath) || part.path || "patch";
    parts.push({ path, change: part });
    signature += diffPartSignature(path, part);
  }
  const snapshot = parts.length > 0 ? { parts, signature } : NO_DIFF_PARTS;
  itemDiffPartsCache.set(item, snapshot);
  return snapshot;
}

/** Changes only when a diff part is added or replaced, not on every streamed token. O(1) per part (zero JSON.stringify). */
function diffPartSignature(path: string, change: DiffChangeContent): string {
  const size =
    change.type === "diff"
      ? (change.oldText?.length ?? -1) + ":" + change.newText.length
      : `p:${change.diff.length}:${change.movePath ?? ""}`;
  return `${path}|${size};`;
}

/** The diff/patch parts of a session's tool calls, in order. Cheap: no line diffing. */
function sessionDiffSnapshot(view: SessionView | undefined): DiffPartsSnapshot {
  if (!view) return NO_DIFF_PARTS;
  const cached = viewDiffPartsCache.get(view.items);
  if (cached) return cached;
  const parts: SessionDiffPart[] = [];
  let signature = "";
  for (const item of view.items) {
    const own = itemDiffParts(item);
    if (own.parts.length === 0) continue;
    for (const part of own.parts) parts.push(part);
    signature += own.signature;
  }
  const snapshot = parts.length > 0 ? { parts, signature } : NO_DIFF_PARTS;
  viewDiffPartsCache.set(view.items, snapshot);
  return snapshot;
}

/** Cheap primitive diff-signature selector for Inspector badges without subscribing to whole `SessionView`. */
export function sessionDiffSignatureFromView(view: SessionView | undefined): string {
  return sessionDiffSnapshot(view).signature;
}

interface CachedMergedFileEntry {
  first?: string;
  last?: string;
  created: boolean;
  patchCount: number;
  lastPatch?: DiffLine[];
  cwd?: string;
  result: UnifiedChangeEntry | null;
}

const mergedFileCache = new Map<string, CachedMergedFileEntry>();
const MERGED_FILE_CACHE_LIMIT = 400;

/**
 * One entry per file with its net change: a file edited several times shows the first old text
 * against the last new text, as the web console does, instead of every intermediate hunk.
 */
function mergeSessionChanges(
  parts: readonly SessionDiffPart[],
  cwd?: string,
): UnifiedChangeEntry[] {
  const byPath = new Map<
    string,
    { first?: string; last?: string; created: boolean; patches: DiffLine[][] }
  >();
  for (const { path, change } of parts) {
    const entry =
      byPath.get(path) ?? { created: false, patches: [] as DiffLine[][] };
    if (change.type === "diff") {
      if (entry.first === undefined && entry.last === undefined) {
        entry.first = change.oldText ?? "";
        entry.created = change.oldText == null;
      }
      entry.last = change.newText;
    } else {
      entry.patches.push(changeLines(change));
    }
    byPath.set(path, entry);
  }

  const out: UnifiedChangeEntry[] = [];
  for (const [rawPath, entry] of byPath) {
    const cacheKey = `${cwd ?? ""}\0${rawPath}`;
    const lastPatch = entry.patches[entry.patches.length - 1];
    const cached = mergedFileCache.get(cacheKey);
    if (
      cached &&
      cached.first === entry.first &&
      cached.last === entry.last &&
      cached.created === entry.created &&
      cached.patchCount === entry.patches.length &&
      cached.lastPatch === lastPatch &&
      cached.cwd === cwd
    ) {
      if (cached.result) out.push(cached.result);
      continue;
    }
    const lines =
      entry.last !== undefined
        ? diffLines(entry.first ?? "", entry.last)
        : entry.patches.flat();
    const stat = diffStat(lines);
    let result: UnifiedChangeEntry | null = null;
    if (!(lines.length > 0 && stat.added === 0 && stat.removed === 0)) {
      const status: GitDiffFileStatus =
        entry.created || (stat.removed === 0 && stat.added > 0 && !entry.first)
          ? "added"
          : entry.last === "" && stat.added === 0
            ? "deleted"
            : "modified";
      result = {
        key: `session:${rawPath}`,
        rawPath,
        path: toRepoRelativePath(rawPath, cwd),
        status,
        lines,
        added: stat.added,
        removed: stat.removed,
        canRevert: false,
      };
      out.push(result);
    }
    if (mergedFileCache.size >= MERGED_FILE_CACHE_LIMIT) {
      const oldest = mergedFileCache.keys().next().value;
      if (oldest !== undefined) mergedFileCache.delete(oldest);
    }
    mergedFileCache.set(cacheKey, {
      first: entry.first,
      last: entry.last,
      created: entry.created,
      patchCount: entry.patches.length,
      lastPatch,
      cwd,
      result,
    });
  }
  return out;
}

/** Net per-file session changes for a view (what the Changes tab and its badge count). */
export function sessionChangesFromView(
  view: SessionView | undefined,
  cwd?: string,
): UnifiedChangeEntry[] {
  return mergeSessionChanges(sessionDiffSnapshot(view).parts, cwd);
}

type ViewsOnlyState = { views: Record<string, SessionView | undefined> };
const NO_VIEWS_STORE: StoreApi<ViewsOnlyState> = createStore(() => ({ views: {} }));
const NO_CHANGE_ENTRIES: UnifiedChangeEntry[] = [];

/** A primitive that changes only when one of the session's diffs does: cheap to subscribe to while it streams. */
function useSessionDiffSignature(
  connection: Connection | undefined,
  sessionId: string | undefined,
): string {
  const store = (connection?.store ?? NO_VIEWS_STORE) as StoreApi<ViewsOnlyState>;
  return useStore(store, (s) =>
    sessionId ? sessionDiffSignatureFromView(s.views[sessionId]) : "",
  );
}

/**
 * The session's net per-file changes, read from the store when its diff signature changes.
 * Works whatever tab is showing, so the Changes pill and panel never drop to zero.
 */
export function useSessionChangeEntriesFromStore(
  connection: Connection | undefined,
  sessionId: string | undefined,
  cwd: string | undefined,
): UnifiedChangeEntry[] {
  const signature = useSessionDiffSignature(connection, sessionId);
  return useMemo(() => {
    if (!connection || !sessionId || !signature) return NO_CHANGE_ENTRIES;
    return sessionChangesFromView(connection.store.getState().views[sessionId], cwd);
  }, [connection, cwd, sessionId, signature]);
}

function countRawLines(text: string): number {
  if (text === "") return 0;
  return text.replace(/\n$/, "").split("\n").length;
}

export function formatHunkUnifiedPatch(
  entry: Pick<
    UnifiedChangeEntry,
    "rawPath" | "status" | "oldNoEol" | "newNoEol" | "oldLineCount" | "newLineCount"
  >,
  hunk: { lines: readonly DiffLine[] },
): { header: string; patch: string } {
  let oldCount = 0;
  let newCount = 0;
  let firstOld: number | undefined;
  let firstNew: number | undefined;
  for (const line of hunk.lines) {
    if (line.kind !== "add") {
      oldCount++;
      if (firstOld === undefined && line.old !== undefined) firstOld = line.old;
    }
    if (line.kind !== "del") {
      newCount++;
      if (firstNew === undefined && line.new !== undefined) firstNew = line.new;
    }
  }
  const oldStart =
    oldCount > 0
      ? (firstOld ?? 1)
      : firstNew !== undefined
        ? Math.max(0, firstNew - 1)
        : 0;
  const newStart =
    newCount > 0
      ? (firstNew ?? 1)
      : firstOld !== undefined
        ? Math.max(0, firstOld - 1)
        : 0;
  const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

  const body: string[] = [];
  for (const line of hunk.lines) {
    if (line.kind === "same") {
      body.push(` ${line.text}`);
      if (
        entry.oldNoEol &&
        entry.newNoEol &&
        entry.oldLineCount !== undefined &&
        entry.newLineCount !== undefined &&
        line.old === entry.oldLineCount &&
        line.new === entry.newLineCount
      ) {
        body.push("\\ No newline at end of file");
      }
    } else if (line.kind === "del") {
      body.push(`-${line.text}`);
      if (
        entry.oldNoEol &&
        entry.oldLineCount !== undefined &&
        line.old === entry.oldLineCount
      ) {
        body.push("\\ No newline at end of file");
      }
    } else {
      body.push(`+${line.text}`);
      if (
        entry.newNoEol &&
        entry.newLineCount !== undefined &&
        line.new === entry.newLineCount
      ) {
        body.push("\\ No newline at end of file");
      }
    }
  }

  const oldHeader =
    entry.status === "added" ||
    entry.status === "untracked" ||
    (entry.oldLineCount === 0 && oldStart === 0 && oldCount === 0)
      ? "--- /dev/null"
      : `--- a/${entry.rawPath}`;
  const newHeader =
    entry.status === "deleted" &&
    entry.newLineCount === 0 &&
    newStart === 0 &&
    newCount === 0
      ? "+++ /dev/null"
      : `+++ b/${entry.rawPath}`;

  return {
    header,
    patch: `${oldHeader}\n${newHeader}\n${header}\n${body.join("\n")}\n`,
  };
}

function mapGitDiffFiles(
  files: readonly GitDiffFile[],
  cwd?: string,
): UnifiedChangeEntry[] {
  return files.map((file) => {
    const lines = file.binary ? [] : diffLines(file.oldText, file.newText);
    const computed = file.binary
      ? { added: file.additions, removed: file.deletions }
      : diffStat(lines);
    return {
      key: `git:${file.path}`,
      rawPath: file.path,
      path: toRepoRelativePath(file.path, cwd),
      rawOldPath: file.oldPath,
      oldPath: file.oldPath ? toRepoRelativePath(file.oldPath, cwd) : undefined,
      status: file.status,
      lines,
      added: file.additions || computed.added,
      removed: file.deletions || computed.removed,
      binary: file.binary,
      canRevert: true,
      oldNoEol: file.oldText.length > 0 && !file.oldText.endsWith("\n"),
      newNoEol: file.newText.length > 0 && !file.newText.endsWith("\n"),
      oldLineCount: file.binary ? 0 : countRawLines(file.oldText),
      newLineCount: file.binary ? 0 : countRawLines(file.newText),
    };
  });
}

interface SplitDiffPair {
  left?: DiffLine;
  right?: DiffLine;
}

function pairDiffLinesForSplit(lines: readonly DiffLine[]): SplitDiffPair[] {
  const pairs: SplitDiffPair[] = [];
  let idx = 0;
  while (idx < lines.length) {
    const cur = lines[idx]!;
    if (cur.kind === "same") {
      pairs.push({ left: cur, right: cur });
      idx++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (idx < lines.length && lines[idx]!.kind === "del") {
      dels.push(lines[idx]!);
      idx++;
    }
    while (idx < lines.length && lines[idx]!.kind === "add") {
      adds.push(lines[idx]!);
      idx++;
    }
    const span = Math.max(dels.length, adds.length);
    for (let k = 0; k < span; k++) {
      pairs.push({ left: dels[k], right: adds[k] });
    }
  }
  return pairs;
}

function renderTokenLine(
  tokens: HighlightToken[] | undefined,
  fallbackText: string,
  inlineRanges?: readonly InlineDiffRange[],
  kind?: DiffLine["kind"],
): ReactNode {
  if (!fallbackText) return " ";
  const markClass =
    kind === "add"
      ? "ls-diff-inline-add"
      : kind === "del"
        ? "ls-diff-inline-del"
        : undefined;
  if (!markClass || !inlineRanges || inlineRanges.length === 0) {
    if (!tokens || tokens.length === 0) return fallbackText;
    return tokens.map((tok, i) =>
      tok.color ? (
        <span key={i} data-syntax-token="" style={{ color: tok.color }}>
          {tok.content}
        </span>
      ) : (
        tok.content
      ),
    );
  }
  const segments = overlayInlineDiffOnTokens(fallbackText, tokens, inlineRanges);
  return segments.map((seg, segIdx) => {
    const content = seg.tokens.map((tok, tokIdx) =>
      tok.color ? (
        <span key={tokIdx} data-syntax-token="" style={{ color: tok.color }}>
          {tok.content}
        </span>
      ) : (
        tok.content
      ),
    );
    return seg.changed ? (
      <mark key={segIdx} className={markClass}>
        {content}
      </mark>
    ) : (
      <Fragment key={segIdx}>{content}</Fragment>
    );
  });
}

interface ActiveCommentDraft {
  path: string;
  side: "old" | "new";
  line: number;
  excerpt: string;
  text: string;
}

const CHANGES_SHIPPING_COPY: Record<
  Locale,
  {
    selectFileLabel: string;
    selectAllFilesLabel: string;
    selectedFilesBadge: string;
    noSelectedFilesHint: string;
    revertHunkAction: string;
    revertHunkConfirmTitle: string;
    revertHunkConfirmBody: string;
    pushShort: string;
    pushSuccess: string;
    pushSuccessTarget: string;
  }
> = {
  zh: {
    selectFileLabel: "勾选以纳入本次提交：{path}",
    selectAllFilesLabel: "全选或取消全选待提交文件",
    selectedFilesBadge: "已选 {selected}/{total}",
    noSelectedFilesHint: "请至少勾选一个要提交的文件",
    revertHunkAction: "回滚此块",
    revertHunkConfirmTitle: "回滚代码块",
    revertHunkConfirmBody: "确定放弃「{path}」中 {header} 的修改吗？此操作无法撤销。",
    pushShort: "推送",
    pushSuccess: "已推送到远端仓库",
    pushSuccessTarget: "已推送到 {target}",
  },
  en: {
    selectFileLabel: "Select file for commit: {path}",
    selectAllFilesLabel: "Select or deselect all changed files",
    selectedFilesBadge: "{selected}/{total} selected",
    noSelectedFilesHint: "Select at least one file to commit",
    revertHunkAction: "Revert hunk",
    revertHunkConfirmTitle: "Revert Hunk",
    revertHunkConfirmBody: "Discard changes in {header} of \"{path}\"? This cannot be undone.",
    pushShort: "Push",
    pushSuccess: "Pushed to remote",
    pushSuccessTarget: "Pushed to {target}",
  },
  ja: {
    selectFileLabel: "コミット対象として選択：{path}",
    selectAllFilesLabel: "変更ファイルをすべて選択または解除",
    selectedFilesBadge: "{selected}/{total} 件選択中",
    noSelectedFilesHint: "コミットするファイルを1つ以上選択してください",
    revertHunkAction: "この差分を戻す",
    revertHunkConfirmTitle: "差分ブロックを元に戻す",
    revertHunkConfirmBody: "「{path}」の {header} の変更を破棄しますか？この操作は取り消せません。",
    pushShort: "プッシュ",
    pushSuccess: "リモートへプッシュしました",
    pushSuccessTarget: "{target} へプッシュしました",
  },
};

interface ChangesDirectoryTreeProps {
  nodes: readonly CompactTreeNode<UnifiedChangeEntry>[];
  selectedKey: string | null;
  onSelectFile: (entry: UnifiedChangeEntry) => void;
  onRevertFile?: (path: string) => void;
  uncheckedPaths?: Readonly<Record<string, boolean>>;
  onToggleCheckFile?: (rawPath: string) => void;
}

function ChangesDirectoryTree({
  nodes,
  selectedKey,
  onSelectFile,
  onRevertFile,
  uncheckedPaths,
  onToggleCheckFile,
}: ChangesDirectoryTreeProps) {
  const { locale, t, ti } = useInspectorI18n();
  const shippingCopy = CHANGES_SHIPPING_COPY[locale] ?? CHANGES_SHIPPING_COPY.zh;
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>(
    {},
  );

  const toggleDir = useCallback((dirId: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [dirId]: !prev[dirId] }));
  }, []);

  const renderNodes = (
    list: readonly CompactTreeNode<UnifiedChangeEntry>[],
    depth: number,
  ): ReactNode =>
    list.map((node) => {
      if (node.kind === "folder") {
        const isCollapsed = Boolean(collapsedDirs[node.id]);
        return (
          <div key={node.id} className="inspector-change-tree-group">
            <button
              type="button"
              role="treeitem"
              aria-expanded={!isCollapsed}
              className="inspector-change-tree-folder"
              style={{ paddingInlineStart: `${8 + depth * 14}px` }}
              onClick={() => toggleDir(node.id)}
            >
              <DesktopIcon
                name={isCollapsed ? "chevron-right" : "chevron-down"}
                size="xs"
                className="inspector-change-tree-chevron"
              />
              <span className="inspector-change-tree-label">{node.label}</span>
              {node.added > 0 || node.removed > 0 ? (
                <span className="inspector-change-tree-stat" data-tabular="">
                  {node.added > 0 ? (
                    <span className="inspector-diff-stat-add">
                      +{formatCompactStat(node.added)}
                    </span>
                  ) : null}
                  {node.removed > 0 ? (
                    <span className="inspector-diff-stat-del">
                      -{formatCompactStat(node.removed)}
                    </span>
                  ) : null}
                </span>
              ) : null}
            </button>
            {!isCollapsed ? renderNodes(node.children, depth + 1) : null}
          </div>
        );
      }

      const isSelected = selectedKey === node.id;
      const entry = node.item;
      const isChecked = !uncheckedPaths?.[entry.rawPath];
      return (
        <div
          key={node.id}
          role="treeitem"
          aria-selected={isSelected}
          data-selected={isSelected ? "true" : undefined}
          className="inspector-change-tree-file-row"
          style={{ paddingInlineStart: `${8 + depth * 14}px` }}
        >
          {entry.canRevert && onToggleCheckFile ? (
            <input
              type="checkbox"
              checked={isChecked}
              aria-label={shippingCopy.selectFileLabel.replace("{path}", entry.path)}
              data-change-file-checkbox={entry.rawPath}
              onClick={(e) => e.stopPropagation()}
              onChange={() => onToggleCheckFile(entry.rawPath)}
              style={{
                margin: 0,
                cursor: "pointer",
                flexShrink: 0,
                accentColor: "var(--ls-accent)",
              }}
            />
          ) : null}
          <button
            type="button"
            className="inspector-change-tree-file"
            title={entry.path}
            onClick={() => onSelectFile(entry)}
          >
            <FileExtBadge path={entry.path} />
            <span className="inspector-change-tree-label">{node.name}</span>
          </button>

          <span className="inspector-change-tree-meta">
            {node.added > 0 || node.removed > 0 ? (
              <span className="inspector-change-tree-stat" data-tabular="">
                {node.added > 0 ? (
                  <span className="inspector-diff-stat-add">
                    +{formatCompactStat(node.added)}
                  </span>
                ) : null}
                {node.removed > 0 ? (
                  <span className="inspector-diff-stat-del">
                    -{formatCompactStat(node.removed)}
                  </span>
                ) : null}
              </span>
            ) : null}

            {entry.canRevert && onRevertFile ? (
              <IconButton
                icon="archive-restore"
                size="icon-sm"
                variant="danger-ghost"
                className="inspector-change-tree-action"
                label={t("desktop.inspector.revertFile")}
                onClick={() => onRevertFile(entry.rawPath)}
              />
            ) : null}
          </span>
        </div>
      );
    });

  return (
    <div
      role="tree"
      aria-label={ti("changesTreeLabel")}
      className="inspector-change-tree"
    >
      {renderNodes(nodes, 0)}
    </div>
  );
}

interface DiffFileCardProps {
  entry: UnifiedChangeEntry;
  layout: DiffLayoutMode;
  isOpen: boolean;
  onOpenChange: (key: string, open: boolean) => void;
  onCardRef?: (key: string, el: HTMLDivElement | null) => void;
  sessionKey: string;
  comments: readonly DiffReviewComment[];
  activeDraft: ActiveCommentDraft | null;
  onOpenDraft: (draft: ActiveCommentDraft) => void;
  onChangeDraft: (text: string) => void;
  onCancelDraft: () => void;
  onSaveDraft: (sendImmediately: boolean) => void;
  onRemoveComment: (id: string) => void;
  onRevertFile?: (path: string) => void;
  onRevertHunk?: (path: string, patch: string, header: string) => void;
  isChecked?: boolean;
  onToggleCheckFile?: (rawPath: string) => void;
  onOpenFile?: (specOrPath: string) => void;
  canSendToAgent: boolean;
}

// Memoised with stable callbacks: the panel re-renders on git loads, drafts and
// scope changes, and each open card re-highlights all its lines when it renders.
const DiffFileCard = memo(function DiffFileCard({
  entry,
  layout,
  isOpen,
  onOpenChange,
  onCardRef,
  comments,
  activeDraft,
  onOpenDraft,
  onChangeDraft,
  onCancelDraft,
  onSaveDraft,
  onRemoveComment,
  onRevertFile,
  onRevertHunk,
  isChecked = true,
  onToggleCheckFile,
  onOpenFile,
  canSendToAgent,
}: DiffFileCardProps) {
  const { locale, t, ti } = useInspectorI18n();
  const shippingCopy = CHANGES_SHIPPING_COPY[locale] ?? CHANGES_SHIPPING_COPY.zh;
  const entryKey = entry.key;
  const canRevertHunk = Boolean(entry.canRevert && !entry.binary && onRevertHunk);
  const handleOpenChange = useCallback(
    (open: boolean) => onOpenChange(entryKey, open),
    [entryKey, onOpenChange],
  );
  const cardRef = useCallback(
    (el: HTMLDivElement | null) => onCardRef?.(entryKey, el),
    [entryKey, onCardRef],
  );

  const visibleHunks = useMemo(
    () => (isOpen ? hunks(entry.lines, 3) : []),
    [entry.lines, isOpen],
  );
  const inlineDiffMap = useMemo(
    () => (isOpen && !entry.binary ? computeHunksInlineDiffs(visibleHunks) : new Map<DiffLine, readonly InlineDiffRange[]>()),
    [entry.binary, isOpen, visibleHunks],
  );
  const hunkPatches = useMemo(
    () =>
      isOpen && !entry.binary
        ? visibleHunks.map((hunk) => formatHunkUnifiedPatch(entry, hunk))
        : [],
    [entry, isOpen, visibleHunks],
  );

  const flattenedLines = useMemo(() => {
    if (!isOpen || layout !== "unified") return [];
    const out: Array<
      | DiffLine
      | {
          kind: "skip";
          count: number;
          hunkIndex: number;
          header: string;
          patch: string;
        }
    > = [];
    visibleHunks.forEach((hunk, hIdx) => {
      const meta = hunkPatches[hIdx];
      if (hunk.skipped > 0 || canRevertHunk) {
        out.push({
          kind: "skip",
          count: hunk.skipped,
          hunkIndex: hIdx,
          header: meta?.header ?? "",
          patch: meta?.patch ?? "",
        });
      }
      out.push(...hunk.lines);
    });
    return out;
  }, [canRevertHunk, hunkPatches, isOpen, layout, visibleHunks]);

  const splitHunks = useMemo(
    () =>
      isOpen && layout === "split"
        ? visibleHunks.map((hunk, hIdx) => ({
            skipped: hunk.skipped,
            header: hunkPatches[hIdx]?.header ?? "",
            patch: hunkPatches[hIdx]?.patch ?? "",
            pairs: pairDiffLinesForSplit(hunk.lines),
          }))
        : [],
    [hunkPatches, isOpen, layout, visibleHunks],
  );

  // Tokenize old and new file views independently so deleted multi-line strings or comments
  // never corrupt Shiki grammar state for subsequent added/context lines.
  const { oldCode, newCode, hasDelLines, lineTokenIndex } = useMemo(() => {
    const indexMap = new Map<DiffLine, { oldIdx?: number; newIdx?: number }>();
    if (!isOpen || entry.binary || visibleHunks.length === 0) {
      return { oldCode: "", newCode: "", hasDelLines: false, lineTokenIndex: indexMap };
    }
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let anyDel = false;
    for (const hunk of visibleHunks) {
      for (const line of hunk.lines) {
        let oldIdx: number | undefined;
        let newIdx: number | undefined;
        if (line.kind === "del") anyDel = true;
        if (line.kind !== "add") {
          oldIdx = oldLines.length;
          oldLines.push(line.text);
        }
        if (line.kind !== "del") {
          newIdx = newLines.length;
          newLines.push(line.text);
        }
        indexMap.set(line, { oldIdx, newIdx });
      }
    }
    return {
      oldCode: oldLines.join("\n"),
      newCode: newLines.join("\n"),
      hasDelLines: anyDel,
      lineTokenIndex: indexMap,
    };
  }, [isOpen, entry.binary, visibleHunks]);

  const language = useMemo(() => grammarForPath(entry.path), [entry.path]);
  const oldTokens = useHighlight(
    oldCode,
    language,
    isOpen && !entry.binary && oldCode.length > 0 && (hasDelLines || layout === "split"),
  );
  const newTokens = useHighlight(
    newCode,
    language,
    isOpen && !entry.binary && newCode.length > 0,
  );
  const tokensForLine = (line: DiffLine, side: "old" | "new") => {
    const slot = lineTokenIndex.get(line);
    if (!slot) return undefined;
    if (side === "old") {
      return slot.oldIdx !== undefined ? oldTokens?.[slot.oldIdx] : undefined;
    }
    return slot.newIdx !== undefined ? newTokens?.[slot.newIdx] : undefined;
  };

  const fileComments = useMemo(
    () => comments.filter((c) => c.path === entry.path),
    [comments, entry.path],
  );

  const statusTone =
    entry.status === "added" || entry.status === "untracked"
      ? "ok"
      : entry.status === "deleted"
        ? "danger"
        : "neutral";

  const statusText =
    entry.status === "untracked"
      ? ti("untrackedBadge")
      : entry.status === "added"
        ? ti("addedBadge")
        : entry.status === "deleted"
          ? ti("deletedBadge")
          : ti("modifiedBadge");

  const renderSavedAndDraft = (
    side: "old" | "new",
    lineNo: number | undefined,
  ) => {
    if (lineNo === undefined) return null;
    const matchingSaved = fileComments.filter(
      (c) => c.side === side && c.startLine === lineNo,
    );
    const isDraftHere =
      activeDraft !== null &&
      activeDraft.path === entry.path &&
      activeDraft.side === side &&
      activeDraft.line === lineNo;

    if (matchingSaved.length === 0 && !isDraftHere) return null;

    return (
      <>
        {matchingSaved.map((saved) => (
          <div key={saved.id} className="inspector-review-saved">
            <div>
              <strong>L{saved.startLine} · </strong>
              <span>{saved.comment}</span>
            </div>
            <IconButton
              icon="trash"
              size="icon-sm"
              variant="ghost"
              label={ti("deleteComment")}
              onClick={() => onRemoveComment(saved.id)}
            />
          </div>
        ))}
        {isDraftHere ? (
          <div className="inspector-review-box">
            <AutoGrowTextarea
              autoFocus
              rows={2}
              value={activeDraft.text}
              placeholder={ti("lineCommentPlaceholder", { line: lineNo })}
              onChange={(e) => onChangeDraft(e.target.value)}
              onEnterSubmit={(e) => {
                e.preventDefault();
                if (activeDraft.text.trim()) {
                  onSaveDraft(false);
                }
              }}
            />
            <div className="inspector-item-row">
              <Button size="xs" variant="ghost" onClick={onCancelDraft}>
                {ti("cancel")}
              </Button>
              <div className="inspector-subbar-group">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!activeDraft.text.trim()}
                  onClick={() => onSaveDraft(false)}
                >
                  {ti("saveComment")}
                </Button>
                {canSendToAgent ? (
                  <Button
                    size="xs"
                    variant="primary"
                    className="inspector-keycap-btn"
                    leadingIcon="send-to-agent"
                    disabled={!activeDraft.text.trim()}
                    onClick={() => onSaveDraft(true)}
                  >
                    {ti("sendCommentsNow")}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </>
    );
  };

  const { basename, parentDir } = useMemo(
    () => splitDiffDisplayPath(entry.path),
    [entry.path],
  );

  return (
    <div ref={cardRef} data-diff-key={entry.key}>
      <Disclosure
        open={isOpen}
        onOpenChange={handleOpenChange}
        className="inspector-diff-card"
        summaryClassName="inspector-diff-card__summary"
        title={
          <span className="inspector-diff-card__title">
            {entry.canRevert && onToggleCheckFile ? (
              <input
                type="checkbox"
                checked={isChecked}
                aria-label={shippingCopy.selectFileLabel.replace("{path}", entry.path)}
                data-card-file-checkbox={entry.rawPath}
                onClick={(e) => e.stopPropagation()}
                onChange={() => onToggleCheckFile(entry.rawPath)}
                style={{
                  margin: 0,
                  cursor: "pointer",
                  flexShrink: 0,
                  accentColor: "var(--ls-accent)",
                }}
              />
            ) : null}
            <FileExtBadge path={entry.path} />
            <span
              className="inspector-diff-card__path"
              title={
                entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path
              }
            >
              <span className="inspector-diff-card__basename">
                {basename}
              </span>
              {parentDir || entry.oldPath ? (
                <span
                  className="inspector-diff-card__dir ls-truncate"
                >
                  {entry.oldPath && parentDir
                    ? `${entry.oldPath} → ${parentDir}`
                    : entry.oldPath
                      ? `← ${entry.oldPath}`
                      : parentDir}
                </span>
              ) : null}
            </span>
            <Badge variant="tag" tone={statusTone}>
              {statusText}
            </Badge>
          </span>
        }
        meta={
          <span
            className="inspector-diff-card__meta"
            onClick={(e) => e.stopPropagation()}
          >
            {entry.added > 0 || entry.removed > 0 ? (
              <span className="inspector-diff-stat-pill" data-tabular="">
                {entry.added > 0 ? (
                  <span className="inspector-diff-stat-add">+{entry.added}</span>
                ) : null}
                {entry.removed > 0 ? (
                  <span className="inspector-diff-stat-del">
                    -{entry.removed}
                  </span>
                ) : null}
              </span>
            ) : null}
            <span className="inspector-diff-card__actions">
              {onOpenFile && entry.status !== "deleted" ? (
                <IconButton
                  icon="file-code"
                  size="icon-sm"
                  label={ti("openFileTab")}
                  onClick={() => onOpenFile(entry.rawPath)}
                />
              ) : null}
              <CopyButton
                value={entry.rawPath}
                label={t("desktop.menu.copyPath")}
                size="sm"
              />
              {entry.canRevert && onRevertFile ? (
                <IconButton
                  icon="archive-restore"
                  size="icon-sm"
                  variant="danger-ghost"
                  label={t("desktop.inspector.revertFile")}
                  onClick={() => onRevertFile(entry.rawPath)}
                />
              ) : null}
            </span>
          </span>
        }
      >
        {entry.binary ? (
          <div className="inspector-panel-scroll">
            <span className="ls-truncate">{ti("binaryFileTitle")}</span>
          </div>
        ) : layout === "unified" ? (
          <div tabIndex={0} className="inspector-diff-scroll">
            <div className="inspector-diff-table">
              {flattenedLines.map((row, idx) => {
                if (row.kind === "skip") {
                  return (
                    <div key={`skip-${idx}`} className="inspector-diff-row" data-kind="skip">
                      <span />
                      <span className="inspector-diff-ln">…</span>
                      <span className="inspector-diff-ln">…</span>
                      <span className="inspector-diff-sign">⋮</span>
                      <span
                        className="inspector-diff-code"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "8px",
                          paddingInlineEnd: "8px",
                        }}
                      >
                        <span>
                          {row.count > 0
                            ? canRevertHunk && row.header
                              ? `${ti("unchangedLines", { count: row.count })} · ${row.header}`
                              : ti("unchangedLines", { count: row.count })
                            : row.header}
                        </span>
                        {canRevertHunk && row.patch ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            leadingIcon="archive-restore"
                            data-revert-hunk={row.hunkIndex}
                            onClick={() =>
                              onRevertHunk?.(entry.rawPath, row.patch, row.header)
                            }
                          >
                            {shippingCopy.revertHunkAction}
                          </Button>
                        ) : null}
                      </span>
                    </div>
                  );
                }
                const side: "old" | "new" = row.kind === "del" ? "old" : "new";
                const targetLine = side === "old" ? row.old : row.new;
                const sign =
                  row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
                return (
                  <div key={`u-${idx}`}>
                    <div className="inspector-diff-row" data-kind={row.kind}>
                      <span>
                        {targetLine !== undefined ? (
                          <button
                            type="button"
                            className="inspector-diff-comment-btn"
                            aria-label={t("desktop.timeline.addLineComment")}
                            title={t("desktop.timeline.addLineComment")}
                            onClick={() =>
                              onOpenDraft({
                                path: entry.path,
                                side,
                                line: targetLine,
                                excerpt: row.text,
                                text: "",
                              })
                            }
                          >
                            <DesktopIcon name="plus" size="xs" />
                          </button>
                        ) : null}
                      </span>
                      <span className="inspector-diff-ln">{row.old ?? ""}</span>
                      <span className="inspector-diff-ln">{row.new ?? ""}</span>
                      <span className="inspector-diff-sign">{sign}</span>
                      <span className="inspector-diff-code">
                        {renderTokenLine(
                          tokensForLine(row, side),
                          row.text,
                          inlineDiffMap.get(row),
                          row.kind,
                        )}
                      </span>
                    </div>
                    {renderSavedAndDraft(side, targetLine)}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div tabIndex={0} className="inspector-diff-scroll">
            <div className="inspector-diff-table">
              {splitHunks.map((hunk, hIdx) => (
                <div key={`hunk-${hIdx}`}>
                  {hunk.skipped > 0 || canRevertHunk ? (
                    <div className="inspector-diff-row" data-kind="skip">
                      <span />
                      <span className="inspector-diff-ln">…</span>
                      <span className="inspector-diff-ln">…</span>
                      <span className="inspector-diff-sign">⋮</span>
                      <span
                        className="inspector-diff-code"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "8px",
                          paddingInlineEnd: "8px",
                        }}
                      >
                        <span>
                          {hunk.skipped > 0
                            ? canRevertHunk && hunk.header
                              ? `${ti("unchangedLines", { count: hunk.skipped })} · ${hunk.header}`
                              : ti("unchangedLines", { count: hunk.skipped })
                            : hunk.header}
                        </span>
                        {canRevertHunk && hunk.patch ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            leadingIcon="archive-restore"
                            data-revert-hunk={hIdx}
                            onClick={() =>
                              onRevertHunk?.(entry.rawPath, hunk.patch, hunk.header)
                            }
                          >
                            {shippingCopy.revertHunkAction}
                          </Button>
                        ) : null}
                      </span>
                    </div>
                  ) : null}
                  {hunk.pairs.map((pair, pIdx) => (
                    <div key={`sp-${hIdx}-${pIdx}`}>
                      <div className="inspector-diff-split-row">
                        <div
                          className="inspector-diff-split-cell"
                          data-kind={pair.left ? pair.left.kind : "empty"}
                        >
                          <span>
                            {pair.left?.old !== undefined ? (
                              <button
                                type="button"
                                className="inspector-diff-comment-btn"
                                aria-label={t(
                                  "desktop.timeline.addLineComment",
                                )}
                                onClick={() =>
                                  onOpenDraft({
                                    path: entry.path,
                                    side: "old",
                                    line: pair.left!.old!,
                                    excerpt: pair.left!.text,
                                    text: "",
                                  })
                                }
                              >
                                <DesktopIcon name="plus" size="xs" />
                              </button>
                            ) : null}
                          </span>
                          <span className="inspector-diff-ln">
                            {pair.left?.old ?? ""}
                          </span>
                          <span className="inspector-diff-sign">
                            {pair.left
                              ? pair.left.kind === "del"
                                ? "-"
                                : " "
                              : ""}
                          </span>
                          <span className="inspector-diff-code">
                            {pair.left
                              ? renderTokenLine(
                                  tokensForLine(pair.left, "old"),
                                  pair.left.text,
                                  inlineDiffMap.get(pair.left),
                                  pair.left.kind,
                                )
                              : ""}
                          </span>
                        </div>
                        <div
                          className="inspector-diff-split-cell"
                          data-kind={pair.right ? pair.right.kind : "empty"}
                        >
                          <span>
                            {pair.right?.new !== undefined ? (
                              <button
                                type="button"
                                className="inspector-diff-comment-btn"
                                aria-label={t(
                                  "desktop.timeline.addLineComment",
                                )}
                                onClick={() =>
                                  onOpenDraft({
                                    path: entry.path,
                                    side: "new",
                                    line: pair.right!.new!,
                                    excerpt: pair.right!.text,
                                    text: "",
                                  })
                                }
                              >
                                <DesktopIcon name="plus" size="xs" />
                              </button>
                            ) : null}
                          </span>
                          <span className="inspector-diff-ln">
                            {pair.right?.new ?? ""}
                          </span>
                          <span className="inspector-diff-sign">
                            {pair.right
                              ? pair.right.kind === "add"
                                ? "+"
                                : " "
                              : ""}
                          </span>
                          <span className="inspector-diff-code">
                            {pair.right
                              ? renderTokenLine(
                                  tokensForLine(pair.right, "new"),
                                  pair.right.text,
                                  inlineDiffMap.get(pair.right),
                                  pair.right.kind,
                                )
                              : ""}
                          </span>
                        </div>
                      </div>
                      {pair.left?.old !== undefined
                        ? renderSavedAndDraft("old", pair.left.old)
                        : null}
                      {pair.right?.new !== undefined
                        ? renderSavedAndDraft("new", pair.right.new)
                        : null}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}
      </Disclosure>
    </div>
  );
});

interface ChangesPanelProps {
  connection?: Connection;
  online: boolean;
  /** The tab is visible: coming back to it re-reads git. */
  active?: boolean;
  sessionId?: string;
  session?: SessionSummary;
  cwd?: string;
  actions?: InspectorSessionActions;
  onStatsChange?: (stats: ChangesStatsSummary) => void;
  onBranchChange?: (branch: string | undefined) => void;
  onOpenFile?: (specOrPath: string) => void;
}

const GIT_DIFF_OUTDATED_COPY: Record<Locale, { title: string; desc: string }> = {
  zh: {
    title: "电脑端版本较旧",
    desc: "当前电脑上的 LinkShell 版本不支持 Git 差异、提交与还原，请更新电脑上的 LinkShell。",
  },
  en: {
    title: "Host update required",
    desc: "LinkShell on this computer is older and does not support Git diff, commit, or revert yet. Please update it.",
  },
  ja: {
    title: "PC 版の更新が必要です",
    desc: "この PC の LinkShell は古いため Git 差分・コミット・復元に対応していません。PC 版を更新してください。",
  },
};

function useChangesMachine(connection?: Connection) {
  return useSyncExternalStore(
    (onStoreChange) =>
      connection ? connection.store.subscribe(onStoreChange) : () => {},
    () => connection?.store.getState().machine,
    () => undefined,
  );
}

interface CachedGitDiff {
  files: GitDiffFile[];
  truncated: boolean;
  branch?: string;
}

const GIT_DIFF_CACHE_MAX = 16;
const gitDiffCache = new Map<string, CachedGitDiff>();

function readGitDiffCache(key: string): CachedGitDiff | undefined {
  const hit = gitDiffCache.get(key);
  if (!hit) return undefined;
  gitDiffCache.delete(key);
  gitDiffCache.set(key, hit);
  return hit;
}

function writeGitDiffCache(key: string, value: CachedGitDiff): void {
  gitDiffCache.delete(key);
  gitDiffCache.set(key, value);
  while (gitDiffCache.size > GIT_DIFF_CACHE_MAX) {
    const oldest = gitDiffCache.keys().next().value;
    if (oldest === undefined) break;
    gitDiffCache.delete(oldest);
  }
}

export function ChangesPanel({
  connection,
  online,
  active = true,
  sessionId,
  session,
  cwd,
  actions,
  onStatsChange,
  onBranchChange,
  onOpenFile,
}: ChangesPanelProps) {
  const { locale, t, ti } = useInspectorI18n();
  const dialogs = useDialogs();
  const machine = useChangesMachine(connection);
  const supportsGitDiff = hasHostFeature(machine, "gitDiff");
  const gitOutdatedCopy = GIT_DIFF_OUTDATED_COPY[locale] ?? GIT_DIFF_OUTDATED_COPY.zh;

  // A worktree session is compared with the branch it started from, so committed work shows too.
  const worktreeBase = (
    session?.worktree as { branch: string; source: string; base?: string } | undefined
  )?.base;
  const gitCacheKey =
    connection && cwd ? `${connection.computer.key}\0${cwd}\0${worktreeBase ?? ""}` : null;
  const initialCachedGit = gitCacheKey ? readGitDiffCache(gitCacheKey) : undefined;

  // Read from the store, not a live `view` prop: the workbench subscribes to that only for the
  // sub-agent tab, and a panel kept mounted behind another tab must keep its entries.
  const sessionEntries = useSessionChangeEntriesFromStore(connection, sessionId, cwd);
  const [sourceMode, setSourceMode] = useState<ChangesSourceMode>(() => {
    if (!sessionId) return "git";
    if (sessionEntries.length === 0 && (initialCachedGit?.files.length ?? 0) > 0) return "git";
    return "session";
  });
  const [layoutMode, setLayoutMode] = useState<DiffLayoutMode>("unified");
  const [gitFiles, setGitFiles] = useState<GitDiffFile[]>(() => initialCachedGit?.files ?? []);
  const [gitTruncated, setGitTruncated] = useState(() => initialCachedGit?.truncated ?? false);
  const [gitBranch, setGitBranch] = useState<string | undefined>(() => initialCachedGit?.branch);
  const [gitLoadState, setGitLoadState] = useState<"idle" | "loading" | "loaded">(() =>
    initialCachedGit ? "loaded" : connection && online && cwd ? "loading" : "idle",
  );
  const gitLoading = gitLoadState === "loading";
  const [gitError, setGitError] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitTrayOpen, setCommitTrayOpen] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [gitPushSupported, setGitPushSupported] = useState(true);
  const [revertHunkSupported, setRevertHunkSupported] = useState(true);
  const [commitFeedback, setCommitFeedback] = useState<string | null>(null);

  useEffect(() => {
    setGitPushSupported(true);
    setRevertHunkSupported(true);
  }, [connection, cwd]);
  const [uncheckedGitPaths, setUncheckedGitPaths] = useState<Record<string, boolean>>({});
  const shippingCopy = CHANGES_SHIPPING_COPY[locale] ?? CHANGES_SHIPPING_COPY.zh;
  const [activeDraft, setActiveDraft] = useState<ActiveCommentDraft | null>(
    null,
  );
  const [selectedFileKey, setSelectedFileKey] = useState<string | null>(null);
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>(
    {},
  );
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const autoSwitchedRef = useRef<string | undefined>(
    initialCachedGit && sessionEntries.length === 0 && initialCachedGit.files.length > 0 ? cwd : undefined,
  );
  const userPickedModeRef = useRef(false);
  const loadSeqRef = useRef(0);

  const reviewKey =
    diffReviewSessionKey(connection?.computer.key, sessionId, cwd) ?? "inspector";
  const comments = useDiffReviews(reviewKey);

  const sessionCountRef = useRef(sessionEntries.length);
  sessionCountRef.current = sessionEntries.length;
  const onBranchChangeRef = useRef(onBranchChange);
  onBranchChangeRef.current = onBranchChange;

  const loadGitDiff = useCallback(async () => {
    if (!connection || !online || !cwd) return;
    if (machine && !supportsGitDiff) {
      if (gitCacheKey) gitDiffCache.delete(gitCacheKey);
      setGitFiles([]);
      setGitTruncated(false);
      setGitBranch(undefined);
      setGitError(gitOutdatedCopy.desc);
      setGitLoadState("loaded");
      return;
    }
    const seq = ++loadSeqRef.current;
    const hasCached = Boolean(gitCacheKey && readGitDiffCache(gitCacheKey));
    if (!hasCached) setGitLoadState("loading");
    setGitError(null);
    try {
      const res = await connection.link.call("git.diff", {
        cwd,
        ...(worktreeBase ? { base: worktreeBase } : {}),
        includeUntracked: true,
      });
      if (seq !== loadSeqRef.current) return;
      const nextFiles = Array.isArray(res?.files) ? res.files : [];
      const nextTruncated = Boolean(res?.truncated);
      const nextBranch = res?.branch;
      if (gitCacheKey) {
        writeGitDiffCache(gitCacheKey, {
          files: nextFiles,
          truncated: nextTruncated,
          branch: nextBranch,
        });
      }
      setGitFiles(nextFiles);
      setGitTruncated(nextTruncated);
      setGitBranch(nextBranch);
      setGitLoadState("loaded");
      onBranchChangeRef.current?.(nextBranch);
      if (
        !userPickedModeRef.current &&
        sessionCountRef.current === 0 &&
        nextFiles.length > 0 &&
        autoSwitchedRef.current !== cwd
      ) {
        autoSwitchedRef.current = cwd;
        setSourceMode("git");
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (gitCacheKey) gitDiffCache.delete(gitCacheKey);
      setGitFiles([]);
      setGitTruncated(false);
      setGitLoadState("loaded");
      setGitError(
        isFeatureUnsupportedError(err)
          ? gitOutdatedCopy.desc
          : formatActionError(err, locale, { fallback: ti("notGitRepo") }),
      );
    }
  }, [connection, online, cwd, machine, supportsGitDiff, gitOutdatedCopy.desc, gitCacheKey, worktreeBase, locale, ti]);

  // A new folder: restore cached diff immediately if warm, otherwise enter loading state (never flash empty).
  const prevCwdRef = useRef(cwd);
  useEffect(() => {
    if (prevCwdRef.current === cwd) return;
    prevCwdRef.current = cwd;
    loadSeqRef.current += 1;
    const cached = gitCacheKey ? readGitDiffCache(gitCacheKey) : undefined;
    setGitFiles(cached?.files ?? []);
    setGitTruncated(cached?.truncated ?? false);
    setGitBranch(cached?.branch);
    setGitLoadState(cached ? "loaded" : connection && online && cwd ? "loading" : "idle");
    setGitError(null);
    setSelectedFileKey(null);
    setOpenOverrides({});
    setUncheckedGitPaths({});
  }, [connection, cwd, gitCacheKey, online]);

  useEffect(() => {
    if (active) void loadGitDiff();
  }, [active, loadGitDiff]);

  // The working tree changes during a turn; re-read once the agent stops (and when its set of
  // edited files grows), rather than polling.
  const sessionState = session?.state;
  const prevSessionStateRef = useRef(sessionState);
  useEffect(() => {
    const prev = prevSessionStateRef.current;
    prevSessionStateRef.current = sessionState;
    if (prev === "running" && sessionState !== "running" && active) {
      void loadGitDiff();
    }
  }, [sessionState, active, loadGitDiff]);
  const prevSessionCountRef = useRef(sessionEntries.length);
  useEffect(() => {
    const prev = prevSessionCountRef.current;
    prevSessionCountRef.current = sessionEntries.length;
    if (active && sessionEntries.length > prev) void loadGitDiff();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only when the edited-file count grows.
  }, [sessionEntries.length]);

  const pickSourceMode = useCallback((mode: ChangesSourceMode) => {
    userPickedModeRef.current = true;
    setSourceMode(mode);
  }, []);

  const gitEntries = useMemo(
    () => mapGitDiffFiles(gitFiles, cwd),
    [gitFiles, cwd],
  );
  const selectedGitEntries = useMemo(
    () => gitEntries.filter((entry) => !uncheckedGitPaths[entry.rawPath]),
    [gitEntries, uncheckedGitPaths],
  );
  const allGitSelected =
    gitEntries.length > 0 && selectedGitEntries.length === gitEntries.length;

  const handleToggleCheckFile = useCallback((rawPath: string) => {
    setUncheckedGitPaths((prev) => {
      const next = { ...prev };
      if (next[rawPath]) delete next[rawPath];
      else next[rawPath] = true;
      return next;
    });
  }, []);

  const handleToggleSelectAllGit = useCallback(() => {
    if (allGitSelected) {
      const allUnchecked: Record<string, boolean> = {};
      for (const entry of gitEntries) allUnchecked[entry.rawPath] = true;
      setUncheckedGitPaths(allUnchecked);
    } else {
      setUncheckedGitPaths({});
    }
  }, [allGitSelected, gitEntries]);

  const activeEntries =
    sourceMode === "git" || !sessionId ? gitEntries : sessionEntries;

  const compactTree = useMemo(
    () => buildCompactChangeTree(activeEntries),
    [activeEntries],
  );

  const activeStats = useMemo<ChangesStatsSummary>(() => {
    let added = 0;
    let removed = 0;
    for (const item of activeEntries) {
      added += item.added;
      removed += item.removed;
    }
    return { files: activeEntries.length, added, removed };
  }, [activeEntries]);

  useEffect(() => {
    onStatsChange?.(activeStats);
  }, [activeStats, onStatsChange]);

  const handleSelectTreeFile = useCallback((entry: UnifiedChangeEntry) => {
    setSelectedFileKey(entry.key);
    setOpenOverrides((prev) => ({ ...prev, [entry.key]: true }));
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const scrollTarget = () => {
      const targetEl = cardRefs.current.get(entry.key);
      if (targetEl && typeof targetEl.scrollIntoView === "function") {
        targetEl.scrollIntoView({
          block: "nearest",
          behavior: reducedMotion ? "auto" : "smooth",
        });
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(scrollTarget);
    } else {
      scrollTarget();
    }
  }, []);

  const handleCommit = useCallback(async () => {
    const trimmed = commitMessage.trim();
    if (
      !trimmed ||
      !connection ||
      !cwd ||
      committing ||
      !supportsGitDiff ||
      selectedGitEntries.length === 0
    ) {
      return;
    }
    setCommitting(true);
    setCommitFeedback(null);
    try {
      const selectedPaths = [
        ...new Set(
          selectedGitEntries.flatMap((entry) =>
            entry.rawOldPath ? [entry.rawPath, entry.rawOldPath] : [entry.rawPath],
          ),
        ),
      ];
      const res = await connection.link.call(
        "git.commit",
        allGitSelected
          ? { cwd, message: trimmed, stageAll: true }
          : { cwd, message: trimmed, paths: selectedPaths },
      );
      setCommitMessage("");
      setCommitTrayOpen(false);
      setUncheckedGitPaths({});
      setCommitFeedback(ti("commitSuccess", { hash: res.sha.slice(0, 7) }));
      if (gitCacheKey) gitDiffCache.delete(gitCacheKey);
      await loadGitDiff();
    } catch (err) {
      if (isFeatureUnsupportedError(err)) setGitPushSupported(false);
      await dialogs.alert(formatActionError(err, locale));
    } finally {
      setCommitting(false);
    }
  }, [
    commitMessage,
    connection,
    cwd,
    committing,
    supportsGitDiff,
    selectedGitEntries,
    allGitSelected,
    ti,
    gitCacheKey,
    loadGitDiff,
    dialogs,
    locale,
  ]);

  const handlePush = useCallback(async () => {
    if (!connection || !cwd || pushing || !supportsGitDiff) return;
    setPushing(true);
    setCommitFeedback(null);
    try {
      const res = await connection.link.call("git.push", { cwd });
      const target =
        res.remote && res.branch
          ? `${res.remote}/${res.branch}`
          : (res.branch ?? res.remote ?? "");
      setCommitFeedback(
        target
          ? shippingCopy.pushSuccessTarget.replace("{target}", target)
          : shippingCopy.pushSuccess,
      );
      if (gitCacheKey) gitDiffCache.delete(gitCacheKey);
      await loadGitDiff();
    } catch (err) {
      if (isFeatureUnsupportedError(err)) setGitPushSupported(false);
      await dialogs.alert(formatActionError(err, locale));
    } finally {
      setPushing(false);
    }
  }, [
    connection,
    cwd,
    pushing,
    supportsGitDiff,
    shippingCopy,
    gitCacheKey,
    loadGitDiff,
    dialogs,
    locale,
  ]);

  const handleRevertHunk = useCallback(
    async (filePath: string, patch: string, header: string) => {
      if (!connection || !cwd || !supportsGitDiff) return;
      const confirmed = await dialogs.confirm(
        shippingCopy.revertHunkConfirmBody
          .replace("{path}", toRepoRelativePath(filePath, cwd))
          .replace("{header}", header),
        {
          title: shippingCopy.revertHunkConfirmTitle,
          confirmLabel: shippingCopy.revertHunkAction,
          cancelLabel: ti("cancel"),
          destructive: true,
        },
      );
      if (!confirmed) return;
      try {
        await connection.link.call("git.revertHunk", { cwd, path: filePath, patch });
        if (gitCacheKey) gitDiffCache.delete(gitCacheKey);
        await loadGitDiff();
      } catch (err) {
        if (isFeatureUnsupportedError(err)) setRevertHunkSupported(false);
        await dialogs.alert(formatActionError(err, locale));
      }
    },
    [
      connection,
      cwd,
      supportsGitDiff,
      dialogs,
      shippingCopy,
      ti,
      gitCacheKey,
      loadGitDiff,
      locale,
    ],
  );

  const handleRevertFile = useCallback(
    async (filePath: string) => {
      if (!connection || !cwd || !supportsGitDiff) return;
      const confirmed = await dialogs.confirm(
        ti("revertConfirmBody", { path: toRepoRelativePath(filePath, cwd) }),
        {
          title: ti("revertConfirmTitle"),
          confirmLabel: t("desktop.inspector.revertFile"),
          cancelLabel: ti("cancel"),
          destructive: true,
        },
      );
      if (!confirmed) return;
      try {
        await connection.link.call("git.revertFile", { cwd, path: filePath });
        if (gitCacheKey) gitDiffCache.delete(gitCacheKey);
        await loadGitDiff();
      } catch (err) {
        if (isFeatureUnsupportedError(err)) setRevertHunkSupported(false);
        await dialogs.alert(formatActionError(err, locale));
      }
    },
    [connection, cwd, supportsGitDiff, dialogs, ti, t, gitCacheKey, loadGitDiff, locale],
  );

  const handleSendAllComments = useCallback(async () => {
    if (!actions || comments.length === 0) return;
    const prompt = formatDiffReviewPrompt(comments);
    if (!prompt) return;
    try {
      await actions.send(prompt);
      diffReviewStore.getState().clearSession(reviewKey);
    } catch (err) {
      await dialogs.alert(formatActionError(err, locale));
    }
  }, [actions, comments, reviewKey, dialogs, locale]);

  const handleSaveDraft = useCallback(
    async (sendImmediately: boolean) => {
      if (!activeDraft || !activeDraft.text.trim()) return;
      const created = diffReviewStore.getState().addComment({
        sessionKey: reviewKey,
        path: activeDraft.path,
        side: activeDraft.side,
        startLine: activeDraft.line,
        endLine: activeDraft.line,
        excerpt: activeDraft.excerpt,
        comment: activeDraft.text.trim(),
      });
      setActiveDraft(null);
      if (sendImmediately && actions) {
        const allForPrompt = [...comments, created];
        const prompt = formatDiffReviewPrompt(allForPrompt);
        try {
          await actions.send(prompt);
          diffReviewStore.getState().clearSession(reviewKey);
        } catch (err) {
          await dialogs.alert(formatActionError(err, locale));
        }
      }
    },
    [activeDraft, reviewKey, actions, comments, dialogs, locale],
  );

  // Stable identities for the memoised cards; the latest handlers are read through refs.
  const handleSaveDraftRef = useRef(handleSaveDraft);
  handleSaveDraftRef.current = handleSaveDraft;
  const handleRevertFileRef = useRef(handleRevertFile);
  handleRevertFileRef.current = handleRevertFile;
  const handleRevertHunkRef = useRef(handleRevertHunk);
  handleRevertHunkRef.current = handleRevertHunk;
  const handleCardOpenChange = useCallback((key: string, nextOpen: boolean) => {
    setOpenOverrides((prev) => ({ ...prev, [key]: nextOpen }));
  }, []);
  const handleCardRef = useCallback((key: string, el: HTMLDivElement | null) => {
    if (el) cardRefs.current.set(key, el);
    else cardRefs.current.delete(key);
  }, []);
  const handleChangeDraft = useCallback((text: string) => {
    setActiveDraft((prev) => (prev ? { ...prev, text } : null));
  }, []);
  const handleCancelDraft = useCallback(() => setActiveDraft(null), []);
  const handleCardSaveDraft = useCallback((sendNow: boolean) => {
    void handleSaveDraftRef.current(sendNow);
  }, []);
  const handleRemoveComment = useCallback(
    (id: string) => diffReviewStore.getState().removeComment(reviewKey, id),
    [reviewKey],
  );
  const handleCardRevert = useCallback((p: string) => {
    void handleRevertFileRef.current(p);
  }, []);
  const handleCardRevertHunk = useCallback(
    (p: string, patch: string, header: string) => {
      void handleRevertHunkRef.current(p, patch, header);
    },
    [],
  );

  return (
    <div className="inspector-panel-fill">
      {/* Single Clean Changes Header Row: branch + uncommitted +X -Y + scope/view + refresh/commit */}
      <div className="inspector-change-branchbar">
        <div className="inspector-subbar-group">
          {gitBranch ? (
            <span className="inspector-branch-pill">
              <DesktopIcon name="git-branch" size="xs" />
              <span className="ls-truncate">{gitBranch}</span>
            </span>
          ) : null}

          {activeStats.added > 0 || activeStats.removed > 0 ? (
            <span className="inspector-change-tree-stat" data-tabular="">
              {activeStats.added > 0 ? (
                <span className="inspector-diff-stat-add">
                  +{formatCompactStat(activeStats.added)}
                </span>
              ) : null}
              {activeStats.removed > 0 ? (
                <span className="inspector-diff-stat-del">
                  -{formatCompactStat(activeStats.removed)}
                </span>
              ) : null}
            </span>
          ) : null}

          {sessionId ? (
            <div
              className="inspector-segmented"
              role="group"
              aria-label={t("desktop.inspector.changes")}
            >
              <button
                type="button"
                className="inspector-segmented-btn"
                aria-pressed={sourceMode === "session"}
                aria-label={t("desktop.inspector.sessionChanges")}
                title={t("desktop.inspector.sessionChanges")}
                onClick={() => pickSourceMode("session")}
              >
                <span>{ti("scopeSessionShort")}</span>
              </button>
              <button
                type="button"
                className="inspector-segmented-btn"
                aria-pressed={sourceMode === "git"}
                aria-label={t("desktop.inspector.gitWorkspace")}
                title={t("desktop.inspector.gitWorkspace")}
                onClick={() => pickSourceMode("git")}
              >
                <span>{ti("scopeGitShort")}</span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="inspector-subbar-group inspector-change-branchbar__tools">
          <div
            className="inspector-segmented"
            role="group"
            aria-label={t("desktop.timeline.unifiedDiff")}
          >
            <button
              type="button"
              className="inspector-segmented-btn"
              aria-pressed={layoutMode === "unified"}
              aria-label={t("desktop.timeline.unifiedDiff")}
              title={t("desktop.timeline.unifiedDiff")}
              onClick={() => setLayoutMode("unified")}
            >
              <DesktopIcon name="unified-diff" size="xs" />
            </button>
            <button
              type="button"
              className="inspector-segmented-btn"
              aria-pressed={layoutMode === "split"}
              aria-label={t("desktop.timeline.splitDiff")}
              title={t("desktop.timeline.splitDiff")}
              onClick={() => setLayoutMode("split")}
            >
              <DesktopIcon name="split-columns" size="xs" />
            </button>
          </div>

          <IconButton
            icon="refresh"
            size="icon-sm"
            label={ti("refresh")}
            loading={gitLoading}
            disabled={!online || !cwd || (Boolean(machine) && !supportsGitDiff)}
            disabledReason={
              !online
                ? ti("offlineTitle")
                : machine && !supportsGitDiff
                  ? gitOutdatedCopy.desc
                  : undefined
            }
            onClick={() => {
              void loadGitDiff();
            }}
          />

          {cwd &&
          (sourceMode === "git" || gitEntries.length > 0 || Boolean(actions)) ? (
            <Button
              size="xs"
              variant={commitTrayOpen ? "secondary" : "ghost"}
              leadingIcon="git-commit"
              aria-expanded={commitTrayOpen}
              data-commit-toggle="true"
              disabled={Boolean(machine) && !supportsGitDiff && !actions}
              disabledReason={
                machine && !supportsGitDiff && !actions
                  ? gitOutdatedCopy.desc
                  : undefined
              }
              onClick={() => setCommitTrayOpen((prev) => !prev)}
            >
              {ti("commitShort")}
            </Button>
          ) : null}

          {cwd ? (
            <Button
              size="xs"
              variant="ghost"
              leadingIcon="upload"
              loading={pushing}
              data-push-action="true"
              disabled={!online || (Boolean(machine) && !supportsGitDiff) || !gitPushSupported}
              disabledReason={
                !online
                  ? ti("offlineTitle")
                  : (machine && !supportsGitDiff) || !gitPushSupported
                    ? gitOutdatedCopy.desc
                    : undefined
              }
              onClick={() => {
                void handlePush();
              }}
            >
              {shippingCopy.pushShort}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Collapsible Commit & Quick Agent Actions Tray */}
      {cwd && commitTrayOpen ? (
        <div className="inspector-commit-tray">
          <div className="inspector-commit-bar">
            {gitEntries.length > 0 && supportsGitDiff ? (
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  flexShrink: 0,
                  cursor: "pointer",
                  color: "var(--ls-fg-2)",
                  fontSize: "var(--ls-text-xs)",
                  lineHeight: "var(--ls-leading-xs)",
                  userSelect: "none",
                }}
              >
                <input
                  type="checkbox"
                  checked={allGitSelected}
                  aria-label={shippingCopy.selectAllFilesLabel}
                  data-select-all-commit="true"
                  onChange={handleToggleSelectAllGit}
                  style={{
                    margin: 0,
                    cursor: "pointer",
                    accentColor: "var(--ls-accent)",
                  }}
                />
                <span data-tabular="">
                  {shippingCopy.selectedFilesBadge
                    .replace("{selected}", String(selectedGitEntries.length))
                    .replace("{total}", String(gitEntries.length))}
                </span>
              </label>
            ) : null}
            <Input
              size="sm"
              className="inspector-commit-input"
              value={commitMessage}
              placeholder={ti("commitPlaceholder")}
              aria-label={t("desktop.inspector.commit")}
              disabled={!online || !supportsGitDiff || gitEntries.length === 0 || committing}
              onChange={(e) => setCommitMessage(e.target.value)}
              onEnterSubmit={() => {
                void handleCommit();
              }}
            />
            <Button
              size="sm"
              variant="primary"
              className="inspector-keycap-btn"
              leadingIcon="git-commit"
              loading={committing}
              disabled={
                !online ||
                !supportsGitDiff ||
                !commitMessage.trim() ||
                selectedGitEntries.length === 0
              }
              disabledReason={
                !online
                  ? ti("offlineTitle")
                  : !supportsGitDiff
                    ? gitOutdatedCopy.desc
                    : gitEntries.length === 0
                      ? ti("noGitChangesTitle")
                      : selectedGitEntries.length === 0
                        ? shippingCopy.noSelectedFilesHint
                        : undefined
              }
              onClick={() => {
                void handleCommit();
              }}
            >
              {t("desktop.inspector.commit")}
            </Button>
          </div>

          {actions ? (
            <div className="inspector-commit-agent-row">
              <Button
                size="xs"
                variant="ghost"
                leadingIcon="git-pull-request"
                disabled={!online}
                disabledReason={!online ? ti("offlineTitle") : undefined}
                onClick={() => {
                  void actions.send(ti("askCommitPrompt"));
                  setCommitTrayOpen(false);
                }}
              >
                {t("desktop.inspector.askAgentCommit")}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                leadingIcon="play"
                disabled={!online}
                disabledReason={!online ? ti("offlineTitle") : undefined}
                onClick={() => {
                  void actions.send(ti("askTestPrompt"));
                  setCommitTrayOpen(false);
                }}
              >
                {t("desktop.inspector.askAgentTest")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="inspector-panel-scroll">
        {commitFeedback ? (
          <div className="inspector-banner" data-tone="accent" role="status">
            <span>{commitFeedback}</span>
            <IconButton
              icon="close"
              size="icon-sm"
              label={ti("cancel")}
              onClick={() => setCommitFeedback(null)}
            />
          </div>
        ) : null}

        {comments.length > 0 ? (
          <div className="inspector-banner" data-tone="accent">
            <span data-tabular="">
              {t("desktop.timeline.submitReview", { count: comments.length })}
            </span>
            <div className="inspector-subbar-group">
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  diffReviewStore.getState().clearSession(reviewKey)
                }
              >
                {ti("clearComments")}
              </Button>
              {actions ? (
                <Button
                  size="xs"
                  variant="primary"
                  className="inspector-keycap-btn"
                  leadingIcon="send-to-agent"
                  onClick={() => {
                    void handleSendAllComments();
                  }}
                >
                  {ti("sendCommentsNow")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {gitTruncated && sourceMode === "git" && !gitError ? (
          <div className="inspector-banner" role="status">
            <span>{ti("changesTruncated")}</span>
          </div>
        ) : null}

        {gitError && sourceMode === "git" ? (
          <EmptyState
            compact
            icon={machine && !supportsGitDiff ? "alert-triangle" : "git-branch"}
            title={machine && !supportsGitDiff ? gitOutdatedCopy.title : ti("notGitRepo")}
            description={gitError}
          />
        ) : activeEntries.length === 0 &&
          gitLoadState === "loading" &&
          (sourceMode === "git" || (!userPickedModeRef.current && sessionEntries.length === 0)) ? (
          <div className="ls-skeleton-list" role="status" aria-busy="true" style={{ padding: "12px" }}>
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index} className="ls-entity-row ls-entity-row--skeleton">
                <Skeleton width={14} height={14} radius="xs" />
                <Skeleton width={index % 2 === 0 ? "56%" : "42%"} height={13} radius="xs" />
                <Skeleton width="18%" height={11} radius="xs" />
              </div>
            ))}
          </div>
        ) : activeEntries.length === 0 ? (
          <EmptyState
            compact
            icon="diff-changes"
            title={
              sourceMode === "git"
                ? ti("noGitChangesTitle")
                : ti("noSessionChangesTitle")
            }
            description={
              sourceMode === "git"
                ? ti("noGitChangesDesc")
                : ti("noSessionChangesDesc")
            }
            actions={
              sourceMode === "session" && cwd ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="git-branch"
                  onClick={() => pickSourceMode("git")}
                >
                  {t("desktop.inspector.gitWorkspace")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            {/* The tree is a table of contents and says where files live: a single file at the
                project root gains nothing from it, its card below already says everything. */}
            {activeEntries.length > 1 || compactTree.some((node) => node.kind === "folder") ? (
              <ChangesDirectoryTree
                nodes={compactTree}
                selectedKey={selectedFileKey}
                onSelectFile={handleSelectTreeFile}
                onRevertFile={
                  sourceMode === "git" && supportsGitDiff
                    ? handleCardRevert
                    : undefined
                }
                uncheckedPaths={
                  sourceMode === "git" && supportsGitDiff
                    ? uncheckedGitPaths
                    : undefined
                }
                onToggleCheckFile={
                  sourceMode === "git" && supportsGitDiff
                    ? handleToggleCheckFile
                    : undefined
                }
              />
            ) : null}

            {/* Crisp Shiki Diff Cards */}
            {activeEntries.map((entry, idx) => {
              const isOpen = openOverrides[entry.key] ?? idx < 8;
              return (
                <DiffFileCard
                  key={entry.key}
                  entry={entry}
                  layout={layoutMode}
                  isOpen={isOpen}
                  onOpenChange={handleCardOpenChange}
                  onCardRef={handleCardRef}
                  sessionKey={reviewKey}
                  comments={comments}
                  // Only the card holding the draft re-renders while it is typed.
                  activeDraft={activeDraft?.path === entry.path ? activeDraft : null}
                  onOpenDraft={setActiveDraft}
                  onChangeDraft={handleChangeDraft}
                  onCancelDraft={handleCancelDraft}
                  onSaveDraft={handleCardSaveDraft}
                  onRemoveComment={handleRemoveComment}
                  onRevertFile={
                    entry.canRevert && supportsGitDiff ? handleCardRevert : undefined
                  }
                  onRevertHunk={
                    entry.canRevert && supportsGitDiff && revertHunkSupported
                      ? handleCardRevertHunk
                      : undefined
                  }
                  isChecked={!uncheckedGitPaths[entry.rawPath]}
                  onToggleCheckFile={
                    entry.canRevert && supportsGitDiff
                      ? handleToggleCheckFile
                      : undefined
                  }
                  onOpenFile={onOpenFile}
                  canSendToAgent={Boolean(actions)}
                />
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
