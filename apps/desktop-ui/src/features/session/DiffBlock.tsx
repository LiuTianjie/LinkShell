import { Fragment, memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import {
  changeLines,
  changeStat,
  hunks,
  type DiffHunk,
  type DiffLine,
} from "@linkshell/client-core";
import type { ToolCallContent } from "@linkshell/wire";
import {
  computeHunksInlineDiffs,
  diffReviewSessionKey,
  diffReviewStore,
  grammarForPath,
  normalizeReviewPath,
  overlayInlineDiffOnTokens,
  splitDiffDisplayPath,
  useDiffReviews,
  useHighlight,
  useT,
  type DiffReviewComment,
  type HighlightToken,
  type InlineDiffRange,
} from "@/core";
import { DesktopIcon } from "@/icons";
import { Button, IconButton, Tooltip } from "@/primitives";
import { openFileInInspector, useSessionCopy } from "./session-helpers";
import "./DiffBlock.css";

type DiffOrPatchContent = Extract<ToolCallContent, { type: "diff" | "patch" }>;

interface DiffStatBadgeProps {
  added: number;
  removed: number;
}

/** Strict visual-system invariant: `+added −removed` with `tabular-nums`, omitting zero sides (never `-0`). */
export function DiffStatBadge({ added, removed }: DiffStatBadgeProps) {
  if (added <= 0 && removed <= 0) return null;
  return (
    <span className="ls-diff-stat">
      {added > 0 && <span className="ls-diff-stat-add">+{added}</span>}
      {removed > 0 && <span className="ls-diff-stat-del">−{removed}</span>}
    </span>
  );
}

interface SplitPair {
  oldLine?: DiffLine;
  newLine?: DiffLine;
}

function pairHunkLinesForSplit(lines: readonly DiffLine[]): SplitPair[] {
  const pairs: SplitPair[] = [];
  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx]!;
    if (line.kind === "same") {
      pairs.push({ oldLine: line, newLine: line });
      idx++;
      continue;
    }
    const removedRun: DiffLine[] = [];
    while (idx < lines.length && lines[idx]!.kind === "del") {
      removedRun.push(lines[idx]!);
      idx++;
    }
    const addedRun: DiffLine[] = [];
    while (idx < lines.length && lines[idx]!.kind === "add") {
      addedRun.push(lines[idx]!);
      idx++;
    }
    const span = Math.max(removedRun.length, addedRun.length);
    for (let k = 0; k < span; k++) {
      pairs.push({
        oldLine: removedRun[k],
        newLine: addedRun[k],
      });
    }
  }
  return pairs;
}

const EMPTY_REVIEWS: readonly DiffReviewComment[] = [];
/** Cap initial inline diff rendering so multi-thousand-line edits never stall timeline layout or Shiki. */
const MAX_INITIAL_DIFF_LINES = 250;

function sliceHunksToLineBudget(
  allHunks: readonly DiffHunk[],
  budget: number,
): { visible: DiffHunk[]; totalLines: number; remainingLines: number } {
  let totalLines = 0;
  for (const hunk of allHunks) totalLines += hunk.lines.length;
  if (totalLines <= budget) {
    return { visible: allHunks as DiffHunk[], totalLines, remainingLines: 0 };
  }
  const visible: DiffHunk[] = [];
  let kept = 0;
  for (const hunk of allHunks) {
    if (kept >= budget) break;
    const room = budget - kept;
    if (hunk.lines.length <= room) {
      visible.push(hunk);
      kept += hunk.lines.length;
    } else {
      visible.push({ ...hunk, lines: hunk.lines.slice(0, room) });
      kept += room;
    }
  }
  return { visible, totalLines, remainingLines: totalLines - kept };
}

function buildHunksForChange(change: DiffOrPatchContent): DiffHunk[] {
  return hunks(changeLines(change));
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

interface DiffBlockProps {
  change: DiffOrPatchContent;
  computerKey: string;
  sessionId?: string;
  sessionKey?: string;
  cwd?: string;
}

export const DiffBlock = memo(function DiffBlock({
  change,
  computerKey,
  sessionId,
  sessionKey,
  cwd,
}: DiffBlockProps) {
  const t = useT();
  const copy = useSessionCopy();
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const [showAllLines, setShowAllLines] = useState(false);
  const [draftAnchor, setDraftAnchor] = useState<{
    side: "old" | "new";
    line: number;
    excerpt: string;
  } | null>(null);
  const draftAnchorRef = useRef(draftAnchor);
  draftAnchorRef.current = draftAnchor;

  const filePath = change.type === "patch" ? change.movePath ?? change.path : change.path;
  const reviewPath = useMemo(() => normalizeReviewPath(filePath, cwd), [filePath, cwd]);
  const { basename: displayBasename, parentDir: displayParentDir } = useMemo(
    () => splitDiffDisplayPath(reviewPath),
    [reviewPath],
  );
  const reviewKey = diffReviewSessionKey(computerKey, sessionId) ?? sessionKey;
  const stat = useMemo(() => changeStat(change), [change]);
  const parsedHunks = useMemo(() => buildHunksForChange(change), [change]);
  const { visible: displayHunks, remainingLines } = useMemo(
    () =>
      showAllLines
        ? { visible: parsedHunks, totalLines: 0, remainingLines: 0 }
        : sliceHunksToLineBudget(parsedHunks, MAX_INITIAL_DIFF_LINES),
    [parsedHunks, showAllLines],
  );
  const inlineDiffMap = useMemo(
    () => computeHunksInlineDiffs(displayHunks),
    [displayHunks],
  );
  const splitHunks = useMemo(
    () =>
      mode === "split"
        ? displayHunks.map((hunk) => ({
            hunk,
            pairs: pairHunkLinesForSplit(hunk.lines),
          }))
        : [],
    [mode, displayHunks],
  );

  // Highlight old and new sides in separate buffers so deleted syntax constructs cannot
  // corrupt tokenization for added/context lines in either unified or split view.
  const { oldCode, newCode, hasDelLines, lineTokenIndex } = useMemo(() => {
    const indexMap = new Map<DiffLine, { oldIdx?: number; newIdx?: number }>();
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let anyDel = false;
    for (const hunk of displayHunks) {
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
  }, [displayHunks]);

  const language = useMemo(() => grammarForPath(reviewPath), [reviewPath]);
  const oldTokens = useHighlight(oldCode, language, oldCode.length > 0 && (hasDelLines || mode === "split"));
  const newTokens = useHighlight(newCode, language, newCode.length > 0);
  const tokensForLine = useCallback(
    (line: DiffLine, side: "old" | "new") => {
      const slot = lineTokenIndex.get(line);
      if (!slot) return undefined;
      if (side === "old") {
        return slot.oldIdx !== undefined ? oldTokens?.[slot.oldIdx] : undefined;
      }
      return slot.newIdx !== undefined ? newTokens?.[slot.newIdx] : undefined;
    },
    [lineTokenIndex, oldTokens, newTokens],
  );

  const allReviews = useDiffReviews(reviewKey);
  const reviewsByLineKey = useMemo(() => {
    const map = new Map<string, DiffReviewComment[]>();
    for (const entry of allReviews) {
      if (entry.path !== reviewPath) continue;
      const key = `${entry.side}:${entry.startLine}`;
      const bucket = map.get(key);
      if (bucket) bucket.push(entry);
      else map.set(key, [entry]);
    }
    return map;
  }, [allReviews, reviewPath]);

  const openEditorForLine = useCallback(
    (side: "old" | "new", lineNumber: number | undefined, text: string) => {
      if (!reviewKey || lineNumber === undefined) return;
      setDraftAnchor({ side, line: lineNumber, excerpt: text });
    },
    [reviewKey],
  );

  const submitLineComment = useCallback(
    (commentText: string) => {
      const anchor = draftAnchorRef.current;
      const trimmed = commentText.trim();
      if (!reviewKey || !anchor || !trimmed) return;
      diffReviewStore.getState().addComment({
        sessionKey: reviewKey,
        path: reviewPath,
        side: anchor.side,
        startLine: anchor.line,
        endLine: anchor.line,
        excerpt: anchor.excerpt,
        comment: trimmed,
      });
      setDraftAnchor(null);
    },
    [reviewKey, reviewPath],
  );

  const cancelComment = useCallback(() => {
    setDraftAnchor(null);
  }, []);

  const removeReview = useCallback(
    (id: string) => {
      if (reviewKey) diffReviewStore.getState().removeComment(reviewKey, id);
    },
    [reviewKey],
  );

  const commentLabel = t("desktop.timeline.addLineComment");
  const canComment = Boolean(reviewKey);

  return (
    <div className="ls-diff-block">
      <div className="ls-diff-header">
        <button
          type="button"
          className="ls-diff-path"
          onClick={() => openFileInInspector(computerKey, sessionId, filePath)}
          title={filePath}
        >
          <DesktopIcon name="diff-changes" size="xs" />
          <span className="ls-diff-path__text">
            {displayParentDir ? (
              <span className="ls-diff-path__dir">{displayParentDir}/</span>
            ) : null}
            <span className="ls-diff-path__base">{displayBasename}</span>
          </span>
        </button>

        <div className="ls-diff-controls">
          <DiffStatBadge added={stat.added} removed={stat.removed} />
          <div className="ls-diff-mode-toggle" role="group" aria-label={copy.diffViewMode}>
            <Tooltip content={t("desktop.timeline.unifiedDiff")}>
              <button
                type="button"
                className="ls-diff-mode-btn"
                data-active={mode === "unified"}
                aria-label={t("desktop.timeline.unifiedDiff")}
                onClick={() => setMode("unified")}
              >
                <DesktopIcon name="unified-diff" size="xs" />
              </button>
            </Tooltip>
            <Tooltip content={t("desktop.timeline.splitDiff")}>
              <button
                type="button"
                className="ls-diff-mode-btn"
                data-active={mode === "split"}
                aria-label={t("desktop.timeline.splitDiff")}
                onClick={() => setMode("split")}
              >
                <DesktopIcon name="split-columns" size="xs" />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>

      <div className="ls-diff-scroll" tabIndex={0}>
        {mode === "unified" ? (
          <table className="ls-diff-table">
            <tbody>
              {displayHunks.map((hunk, hunkIdx) => (
                <UnifiedHunkRows
                  key={hunkIdx}
                  hunk={hunk}
                  showSeparator={hunkIdx > 0}
                  canComment={canComment}
                  commentLabel={commentLabel}
                  reviewsByLineKey={reviewsByLineKey}
                  draftAnchor={draftAnchor}
                  onOpenComment={openEditorForLine}
                  onSubmitComment={submitLineComment}
                  onCancelComment={cancelComment}
                  onDeleteReview={removeReview}
                  tokensForLine={tokensForLine}
                  inlineDiffMap={inlineDiffMap}
                  copy={copy}
                />
              ))}
            </tbody>
          </table>
        ) : (
          <div className="ls-diff-split-hunks">
            {splitHunks.map(({ pairs }, hunkIdx) => (
              <div key={hunkIdx}>
                {hunkIdx > 0 && <div className="ls-diff-hunk-sep">⋯</div>}
                <table className="ls-diff-table ls-diff-split-table">
                  <colgroup>
                    <col className="ls-diff-col-ln" />
                    <col className="ls-diff-col-code" />
                    <col className="ls-diff-col-ln" />
                    <col className="ls-diff-col-code" />
                  </colgroup>
                  <tbody>
                    {pairs.map((pair, pairIdx) => {
                      const leftNum = pair.oldLine?.old;
                      const rightNum = pair.newLine?.new;
                      const leftReviews =
                        leftNum !== undefined
                          ? (reviewsByLineKey.get(`old:${leftNum}`) ?? EMPTY_REVIEWS)
                          : EMPTY_REVIEWS;
                      const rightReviews =
                        rightNum !== undefined
                          ? (reviewsByLineKey.get(`new:${rightNum}`) ?? EMPTY_REVIEWS)
                          : EMPTY_REVIEWS;
                      const editingLeft =
                        draftAnchor !== null &&
                        draftAnchor.side === "old" &&
                        leftNum !== undefined &&
                        draftAnchor.line === leftNum;
                      const editingRight =
                        draftAnchor !== null &&
                        draftAnchor.side === "new" &&
                        rightNum !== undefined &&
                        draftAnchor.line === rightNum;
                      return (
                        <SplitPairRows
                          key={pairIdx}
                          pair={pair}
                          canComment={canComment}
                          commentLabel={commentLabel}
                          leftReviews={leftReviews}
                          rightReviews={rightReviews}
                          editingLeft={editingLeft}
                          editingRight={editingRight}
                          leftTokens={pair.oldLine ? tokensForLine(pair.oldLine, "old") : undefined}
                          rightTokens={pair.newLine ? tokensForLine(pair.newLine, "new") : undefined}
                          leftInlineRanges={pair.oldLine ? inlineDiffMap.get(pair.oldLine) : undefined}
                          rightInlineRanges={pair.newLine ? inlineDiffMap.get(pair.newLine) : undefined}
                          onOpenComment={openEditorForLine}
                          onSubmitComment={submitLineComment}
                          onCancelComment={cancelComment}
                          onDeleteReview={removeReview}
                          copy={copy}
                        />
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        )}
      </div>
      {remainingLines > 0 ? (
        <button
          type="button"
          className="ls-diff-expand-btn"
          onClick={() => setShowAllLines(true)}
        >
          {copy.showFullDiff(remainingLines)}
        </button>
      ) : null}
    </div>
  );
});

interface UnifiedHunkRowsProps {
  hunk: DiffHunk;
  showSeparator: boolean;
  canComment: boolean;
  commentLabel: string;
  reviewsByLineKey: ReadonlyMap<string, DiffReviewComment[]>;
  draftAnchor: { side: "old" | "new"; line: number; excerpt: string } | null;
  onOpenComment: (side: "old" | "new", line: number | undefined, text: string) => void;
  onSubmitComment: (commentText: string) => void;
  onCancelComment: () => void;
  onDeleteReview: (id: string) => void;
  tokensForLine: (line: DiffLine, side: "old" | "new") => HighlightToken[] | undefined;
  inlineDiffMap: ReadonlyMap<DiffLine, readonly InlineDiffRange[]>;
  copy: ReturnType<typeof useSessionCopy>;
}

const UnifiedHunkRows = memo(function UnifiedHunkRows({
  hunk,
  showSeparator,
  canComment,
  commentLabel,
  reviewsByLineKey,
  draftAnchor,
  onOpenComment,
  onSubmitComment,
  onCancelComment,
  onDeleteReview,
  tokensForLine,
  inlineDiffMap,
  copy,
}: UnifiedHunkRowsProps) {
  return (
    <>
      {showSeparator && (
        <tr>
          <td colSpan={4} className="ls-diff-hunk-sep">
            ⋯
          </td>
        </tr>
      )}
      {hunk.lines.map((line, idx) => {
        const side: "old" | "new" = line.kind === "del" ? "old" : "new";
        const lineNum = side === "old" ? line.old : line.new;
        const matchingReviews =
          lineNum !== undefined
            ? (reviewsByLineKey.get(`${side}:${lineNum}`) ?? EMPTY_REVIEWS)
            : EMPTY_REVIEWS;
        const isEditingThis =
          draftAnchor !== null && draftAnchor.side === side && draftAnchor.line === lineNum;
        const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";

        return (
          <UnifiedLineFragment
            key={idx}
            line={line}
            side={side}
            lineNum={lineNum}
            sign={sign}
            tokens={tokensForLine(line, side)}
            inlineRanges={inlineDiffMap.get(line)}
            canComment={canComment && lineNum !== undefined}
            commentLabel={commentLabel}
            onOpenComment={onOpenComment}
            matchingReviews={matchingReviews}
            isEditingThis={isEditingThis}
            onSubmitComment={onSubmitComment}
            onCancelComment={onCancelComment}
            onDeleteReview={onDeleteReview}
            copy={copy}
          />
        );
      })}
    </>
  );
});

const UnifiedLineFragment = memo(function UnifiedLineFragment({
  line,
  side,
  lineNum,
  sign,
  tokens,
  inlineRanges,
  canComment,
  commentLabel,
  onOpenComment,
  matchingReviews,
  isEditingThis,
  onSubmitComment,
  onCancelComment,
  onDeleteReview,
  copy,
}: {
  line: DiffLine;
  side: "old" | "new";
  lineNum: number | undefined;
  sign: string;
  tokens: HighlightToken[] | undefined;
  inlineRanges: readonly InlineDiffRange[] | undefined;
  canComment: boolean;
  commentLabel: string;
  onOpenComment: (side: "old" | "new", line: number | undefined, text: string) => void;
  matchingReviews: readonly DiffReviewComment[];
  isEditingThis: boolean;
  onSubmitComment: (commentText: string) => void;
  onCancelComment: () => void;
  onDeleteReview: (id: string) => void;
  copy: ReturnType<typeof useSessionCopy>;
}) {
  return (
    <>
      <tr className="ls-diff-row" data-kind={line.kind}>
        <td className="ls-diff-ln">{line.old ?? ""}</td>
        <td className="ls-diff-ln">{line.new ?? ""}</td>
        <td className="ls-diff-sign">{sign}</td>
        <td className="ls-diff-code">
          {canComment && (
            <button
              type="button"
              className="ls-diff-comment-btn"
              aria-label={commentLabel}
              title={commentLabel}
              onClick={() => onOpenComment(side, lineNum, line.text)}
            >
              +
            </button>
          )}
          {renderTokenLine(tokens, line.text, inlineRanges, line.kind)}
        </td>
      </tr>
      {matchingReviews.map((review) => (
        <tr key={review.id}>
          <td colSpan={4}>
            <SavedCommentRow
              review={review}
              deleteLabel={copy.deleteComment}
              onDelete={onDeleteReview}
            />
          </td>
        </tr>
      ))}
      {isEditingThis && (
        <tr>
          <td colSpan={4}>
            <InlineCommentComposer
              key={`${side}:${lineNum}`}
              lineLabel={`L${line.kind === "del" ? line.old : line.new}`}
              onSave={onSubmitComment}
              onCancel={onCancelComment}
              copy={copy}
            />
          </td>
        </tr>
      )}
    </>
  );
});

const SplitPairRows = memo(function SplitPairRows({
  pair,
  canComment,
  commentLabel,
  leftReviews,
  rightReviews,
  editingLeft,
  editingRight,
  leftTokens,
  rightTokens,
  leftInlineRanges,
  rightInlineRanges,
  onOpenComment,
  onSubmitComment,
  onCancelComment,
  onDeleteReview,
  copy,
}: {
  pair: SplitPair;
  canComment: boolean;
  commentLabel: string;
  leftReviews: readonly DiffReviewComment[];
  rightReviews: readonly DiffReviewComment[];
  editingLeft: boolean;
  editingRight: boolean;
  leftTokens: HighlightToken[] | undefined;
  rightTokens: HighlightToken[] | undefined;
  leftInlineRanges: readonly InlineDiffRange[] | undefined;
  rightInlineRanges: readonly InlineDiffRange[] | undefined;
  onOpenComment: (side: "old" | "new", line: number | undefined, text: string) => void;
  onSubmitComment: (commentText: string) => void;
  onCancelComment: () => void;
  onDeleteReview: (id: string) => void;
  copy: ReturnType<typeof useSessionCopy>;
}) {
  const leftLine = pair.oldLine;
  const rightLine = pair.newLine;
  const leftNum = leftLine?.old;
  const rightNum = rightLine?.new;
  const leftKind = !leftLine ? "empty" : leftLine.kind === "del" ? "del" : "same";
  const rightKind = !rightLine ? "empty" : rightLine.kind === "add" ? "add" : "same";

  return (
    <>
      <tr className="ls-diff-row ls-diff-split-tr">
        <td className="ls-diff-ln ls-diff-split-cell" data-kind={leftKind}>
          {leftNum ?? ""}
        </td>
        <td className="ls-diff-code ls-diff-split-cell ls-diff-split-divider" data-kind={leftKind}>
          {leftLine ? (
            <>
              {canComment && leftNum !== undefined && (
                <button
                  type="button"
                  className="ls-diff-comment-btn"
                  aria-label={commentLabel}
                  title={commentLabel}
                  onClick={() => onOpenComment("old", leftNum, leftLine.text)}
                >
                  +
                </button>
              )}
              {renderTokenLine(leftTokens, leftLine.text, leftInlineRanges, leftLine.kind)}
            </>
          ) : (
            " "
          )}
        </td>
        <td className="ls-diff-ln ls-diff-split-cell" data-kind={rightKind}>
          {rightNum ?? ""}
        </td>
        <td className="ls-diff-code ls-diff-split-cell" data-kind={rightKind}>
          {rightLine ? (
            <>
              {canComment && rightNum !== undefined && (
                <button
                  type="button"
                  className="ls-diff-comment-btn"
                  aria-label={commentLabel}
                  title={commentLabel}
                  onClick={() => onOpenComment("new", rightNum, rightLine.text)}
                >
                  +
                </button>
              )}
              {renderTokenLine(rightTokens, rightLine.text, rightInlineRanges, rightLine.kind)}
            </>
          ) : (
            " "
          )}
        </td>
      </tr>
      {leftReviews.map((review) => (
        <tr key={review.id}>
          <td colSpan={4}>
            <SavedCommentRow
              review={review}
              deleteLabel={copy.deleteComment}
              onDelete={onDeleteReview}
            />
          </td>
        </tr>
      ))}
      {editingLeft && (
        <tr>
          <td colSpan={4}>
            <InlineCommentComposer
              key={`old:${leftNum}`}
              lineLabel={`L${leftNum}`}
              onSave={onSubmitComment}
              onCancel={onCancelComment}
              copy={copy}
            />
          </td>
        </tr>
      )}
      {rightReviews.map((review) => (
        <tr key={review.id}>
          <td colSpan={4}>
            <SavedCommentRow
              review={review}
              deleteLabel={copy.deleteComment}
              onDelete={onDeleteReview}
            />
          </td>
        </tr>
      ))}
      {editingRight && (
        <tr>
          <td colSpan={4}>
            <InlineCommentComposer
              key={`new:${rightNum}`}
              lineLabel={`L${rightNum}`}
              onSave={onSubmitComment}
              onCancel={onCancelComment}
              copy={copy}
            />
          </td>
        </tr>
      )}
    </>
  );
});

const SavedCommentRow = memo(function SavedCommentRow({
  review,
  deleteLabel,
  onDelete,
}: {
  review: DiffReviewComment;
  deleteLabel: string;
  onDelete: (id: string) => void;
}) {
  return (
    <div className="ls-diff-saved-comment">
      <div>
        <strong className="ls-diff-saved-comment__line">L{review.startLine}:</strong>
        <span>{review.comment}</span>
      </div>
      <IconButton
        icon="trash"
        size="icon-sm"
        label={deleteLabel}
        onClick={() => onDelete(review.id)}
      />
    </div>
  );
});

/** Owns its own textarea state so typing a line comment never re-renders the surrounding diff table. */
const InlineCommentComposer = memo(function InlineCommentComposer({
  lineLabel,
  onSave,
  onCancel,
  copy,
}: {
  lineLabel: string;
  onSave: (commentText: string) => void;
  onCancel: () => void;
  copy: ReturnType<typeof useSessionCopy>;
}) {
  const [value, setValue] = useState("");
  const submit = () => {
    if (!value.trim()) return;
    onSave(value);
  };
  return (
    <div className="ls-diff-comment-box">
      <div className="ls-composer-chip-desc">{lineLabel}</div>
      <textarea
        className="ls-diff-comment-input"
        rows={2}
        value={value}
        placeholder={copy.reviewPlaceholder}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        autoFocus
      />
      <div className="ls-diff-comment-actions">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {copy.cancelAction}
        </Button>
        <Button size="sm" variant="primary" disabled={!value.trim()} onClick={submit}>
          {copy.saveComment}
        </Button>
      </div>
    </div>
  );
});
