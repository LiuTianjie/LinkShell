import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { ProjectFileEntry } from "@linkshell/wire";
import {
  createPastedBlock,
  isLargePaste,
  reportDesktopError,
  useComposerSendKey,
  useT,
  type Connection,
  type PastedTextBlock,
} from "@/core";
import { DesktopIcon } from "@/icons";
import { IconButton, Tooltip, isImeComposing } from "@/primitives";
import { ImageLightboxDialog, type LightboxImage } from "./ImageLightboxDialog";
import type { ComposerQuoteItem } from "./composer-quotes";
import {
  detectAtFileMention,
  extractCommandQuery,
  filterSlashCommands,
  prepareComposerAttachment,
  useSessionCopy,
  type ComposerAttachment,
  type SlashCommandItem,
} from "./session-helpers";

interface ComposerBoxProps {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  textareaAriaLabel: string;
  disabled?: boolean;
  connection?: Connection;
  cwd?: string;
  commands?: readonly SlashCommandItem[];
  attachments: readonly ComposerAttachment[];
  onAddAttachments: (added: ComposerAttachment[]) => void;
  onRemoveAttachment: (id: string) => void;
  pastedBlocks: readonly PastedTextBlock[];
  onAddPastedBlock: (block: PastedTextBlock) => void;
  onExpandPastedBlock: (id: string) => void;
  onRemovePastedBlock: (id: string) => void;
  quotes?: readonly ComposerQuoteItem[];
  onExpandQuote?: (id: string) => void;
  onRemoveQuote?: (id: string) => void;
  /** Previously sent prompts (oldest -> newest) for `↑ / ↓` history recall. */
  promptHistory?: readonly string[];
  /** Lazy getter for prompt history so callers avoid subscribing to 60 Hz timeline updates. */
  getPromptHistory?: () => readonly string[];
  headerSlot?: ReactNode;
  onSubmit: (options?: { steerNow?: boolean }) => void;
  onCycleMode?: () => void;
  /** Esc with no popup open: stop the running turn (the old web composer's `onCancel`). */
  onCancel?: () => void;
  leftControls?: ReactNode;
  rightControls: ReactNode;
  autoFocus?: boolean;
}

export function ComposerBox({
  value,
  onChange,
  placeholder,
  textareaAriaLabel,
  disabled = false,
  connection,
  cwd,
  commands = [],
  attachments,
  onAddAttachments,
  onRemoveAttachment,
  pastedBlocks,
  onAddPastedBlock,
  onExpandPastedBlock,
  onRemovePastedBlock,
  quotes = [],
  onExpandQuote,
  onRemoveQuote,
  promptHistory,
  getPromptHistory,
  headerSlot,
  onSubmit,
  onCycleMode,
  onCancel,
  leftControls,
  rightControls,
  autoFocus = false,
}: ComposerBoxProps) {
  const t = useT();
  const copy = useSessionCopy();
  const sendKeyMode = useComposerSendKey();
  const listboxId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const popupListRef = useRef<HTMLDivElement | null>(null);

  // Prompt history recall state (`-1` = not browsing; `0` = newest sent prompt).
  const historyIndexRef = useRef(-1);
  const historyDraftRef = useRef("");
  const historySnapshotRef = useRef<readonly string[]>([]);

  const [caretOffset, setCaretOffset] = useState(value.length);
  const [dragging, setDragging] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<LightboxImage | null>(null);
  const [dismissedPopupKey, setDismissedPopupKey] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [fileCandidates, setFileCandidates] = useState<ProjectFileEntry[]>([]);

  const slashQuery = useMemo(() => extractCommandQuery(value), [value]);
  const matchingCommands = useMemo(
    () => (slashQuery !== null ? filterSlashCommands(commands, slashQuery) : []),
    [commands, slashQuery],
  );

  const atMatch = useMemo(
    () => (slashQuery === null ? detectAtFileMention(value, caretOffset) : null),
    [caretOffset, slashQuery, value],
  );
  const atActive = atMatch !== null;
  const atQuery = atMatch?.query;

  // Debounced `fs.projectFiles` lookup (90ms) keyed on primitive query string so unrelated
  // caret/text updates never cancel or duplicate in-flight searches.
  useEffect(() => {
    if (!atActive || !connection || !cwd?.trim()) {
      setFileCandidates([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void connection.link
        .call("fs.projectFiles", {
          cwd: cwd.trim(),
          query: atQuery || undefined,
          limit: 20,
        })
        .then((res) => {
          if (alive) setFileCandidates(res.files ?? []);
        })
        .catch(() => {
          if (alive) setFileCandidates([]);
        });
    }, 90);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [atActive, atQuery, connection, cwd]);

  const activePopupKey =
    slashQuery !== null
      ? `cmd:${slashQuery}`
      : atMatch
        ? `at:${atMatch.start}:${atMatch.query}`
        : null;

  useEffect(() => {
    setSelectedIndex(0);
  }, [activePopupKey, matchingCommands.length, fileCandidates.length]);

  const showSlashPopup =
    slashQuery !== null &&
    matchingCommands.length > 0 &&
    dismissedPopupKey !== activePopupKey;

  const showAtPopup =
    !showSlashPopup &&
    atMatch !== null &&
    fileCandidates.length > 0 &&
    dismissedPopupKey !== activePopupKey;

  const popupCount = showSlashPopup
    ? matchingCommands.length
    : showAtPopup
      ? fileCandidates.length
      : 0;
  const safeSelectedIndex =
    popupCount === 0 ? 0 : Math.min(selectedIndex, popupCount - 1);
  const activeOptionId =
    popupCount > 0 ? `${listboxId}-opt-${safeSelectedIndex}` : undefined;

  useEffect(() => {
    if (popupCount === 0) return;
    const option = popupListRef.current?.querySelector<HTMLElement>(
      '[data-selected="true"]',
    );
    option?.scrollIntoView?.({ block: "nearest" });
  }, [popupCount, safeSelectedIndex]);

  const applySlashCommand = (cmd: SlashCommandItem) => {
    const next = `/${cmd.name} `;
    onChange(next);
    setDismissedPopupKey(null);
    queueMicrotask(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
        setCaretOffset(next.length);
      }
    });
  };

  const applyFileMention = (entry: ProjectFileEntry) => {
    if (!atMatch) return;
    const inserted = `@${entry.relativePath}${entry.isDir ? "/" : " "}`;
    const next = value.slice(0, atMatch.start) + inserted + value.slice(atMatch.end);
    const nextCaret = atMatch.start + inserted.length;
    onChange(next);
    if (!entry.isDir) setDismissedPopupKey(activePopupKey);
    queueMicrotask(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
        setCaretOffset(nextCaret);
      }
    });
  };

  const ingestFiles = async (files: Iterable<File>) => {
    const added: ComposerAttachment[] = [];
    for (const rawFile of files) {
      try {
        const prepared = await prepareComposerAttachment(rawFile);
        added.push(prepared);
      } catch (error) {
        reportDesktopError(error);
      }
    }
    if (added.length > 0) {
      onAddAttachments(added);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    const clipboardFiles = Array.from(event.clipboardData?.files ?? []);
    if (clipboardFiles.length > 0) {
      event.preventDefault();
      void ingestFiles(clipboardFiles);
      return;
    }
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text && isLargePaste(text)) {
      event.preventDefault();
      onAddPastedBlock(createPastedBlock(text));
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    if (disabled) return;
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      void ingestFiles(dropped);
    }
  };

  const resetHistoryBrowse = () => {
    historyIndexRef.current = -1;
    historySnapshotRef.current = [];
  };

  const applyHistoryText = (next: string) => {
    onChange(next);
    queueMicrotask(() => {
      const el = textareaRef.current;
      if (el) {
        el.setSelectionRange(next.length, next.length);
        setCaretOffset(next.length);
      }
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // CRITICAL (`modern-web-guidance` / CJK IME rule): NEVER intercept keys while IME is composing!
    if (isImeComposing(event)) return;

    if (event.key === "Tab" && event.shiftKey && onCycleMode) {
      event.preventDefault();
      onCycleMode();
      return;
    }

    if (popupCount > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((idx) => (idx + 1) % popupCount);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((idx) => (idx - 1 + popupCount) % popupCount);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedPopupKey(activePopupKey);
        return;
      }
      if (
        (event.key === "Tab" && !event.shiftKey) ||
        (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey)
      ) {
        event.preventDefault();
        if (showSlashPopup) {
          const picked = matchingCommands[selectedIndex] ?? matchingCommands[0];
          if (picked) applySlashCommand(picked);
        } else if (showAtPopup) {
          const picked = fileCandidates[selectedIndex] ?? fileCandidates[0];
          if (picked) applyFileMention(picked);
        }
        return;
      }
    }

    // Prompt history recall (`↑` / `↓`) when empty (caret at 0) or actively browsing history.
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      const el = event.currentTarget;
      const selStart = el.selectionStart ?? 0;
      const selEnd = el.selectionEnd ?? selStart;
      const collapsed = selStart === selEnd;

      if (event.key === "ArrowUp" && collapsed) {
        const browsing = historyIndexRef.current >= 0;
        const canEnterFromEmpty = !browsing && value.length === 0 && selStart === 0;
        const canStepWhileBrowsing =
          browsing &&
          (selStart === 0 ||
            selStart === value.length ||
            !value.slice(0, selStart).includes("\n"));

        if (canEnterFromEmpty || canStepWhileBrowsing) {
          if (!browsing) {
            const raw = getPromptHistory ? getPromptHistory() : promptHistory ?? [];
            if (raw.length > 0) {
              historyDraftRef.current = value;
              historySnapshotRef.current = [...raw].reverse();
              historyIndexRef.current = 0;
              event.preventDefault();
              applyHistoryText(historySnapshotRef.current[0]!);
              return;
            }
          } else {
            const nextIdx = historyIndexRef.current + 1;
            if (nextIdx < historySnapshotRef.current.length) {
              historyIndexRef.current = nextIdx;
              event.preventDefault();
              applyHistoryText(historySnapshotRef.current[nextIdx]!);
              return;
            }
          }
        }
      } else if (event.key === "ArrowDown" && collapsed && historyIndexRef.current >= 0) {
        const canStepForward =
          selStart === 0 ||
          selStart === value.length ||
          !value.slice(selEnd).includes("\n");
        if (canStepForward) {
          event.preventDefault();
          if (historyIndexRef.current > 0) {
            const nextIdx = historyIndexRef.current - 1;
            historyIndexRef.current = nextIdx;
            applyHistoryText(historySnapshotRef.current[nextIdx]!);
          } else {
            const draft = historyDraftRef.current;
            resetHistoryBrowse();
            applyHistoryText(draft);
          }
          return;
        }
      }
    }

    if (event.key === "Escape" && onCancel) {
      event.preventDefault();
      onCancel();
      return;
    }

    if (event.key === "Enter" && !event.altKey) {
      const isMod = event.metaKey || event.ctrlKey;
      if (sendKeyMode === "mod-enter") {
        // Conflict-free Mod+Enter mode:
        // - Enter: newline
        // - Mod+Enter: send (or queue while streaming)
        // - Shift+Mod+Enter: interrupt / steer immediately
        if (isMod) {
          event.preventDefault();
          resetHistoryBrowse();
          onSubmit({ steerNow: event.shiftKey });
        }
      } else if (!event.shiftKey) {
        // Default Enter mode:
        // - Enter: send (or queue while streaming)
        // - Shift+Enter: newline
        // - Mod+Enter: interrupt / steer immediately
        event.preventDefault();
        resetHistoryBrowse();
        onSubmit({ steerNow: isMod });
      }
    }
  };

  return (
    <div
      className="ls-composer-box"
      data-dragging={dragging || undefined}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        // Leaving for a child (the textarea) is not leaving the box; leaving the box from a child is.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragging(false);
        }
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length > 0) void ingestFiles(files);
        }}
      />

      {(showSlashPopup || showAtPopup) && (
        <div
          ref={popupListRef}
          id={listboxId}
          role="listbox"
          className="ls-composer-popup"
          aria-label={showSlashPopup ? copy.commandsHeading : copy.filesHeading}
        >
          {showSlashPopup
            ? matchingCommands.map((cmd, idx) => (
                <button
                  key={cmd.name}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === safeSelectedIndex}
                  className="ls-composer-popup-item"
                  data-selected={idx === safeSelectedIndex}
                  onMouseMove={() => {
                    if (selectedIndex !== idx) setSelectedIndex(idx);
                  }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashCommand(cmd);
                  }}
                >
                  <DesktopIcon name="terminal" size="xs" />
                  <span className="ls-composer-popup-cmd" title={`/${cmd.name}`}>
                    /{cmd.name}
                    {cmd.hint ? (
                      <span className="ls-composer-popup-hint">{cmd.hint}</span>
                    ) : null}
                  </span>
                  <span className="ls-composer-popup-meta">{cmd.description}</span>
                </button>
              ))
            : fileCandidates.map((entry, idx) => (
                <button
                  key={entry.path}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === safeSelectedIndex}
                  className="ls-composer-popup-item"
                  data-selected={idx === safeSelectedIndex}
                  onMouseMove={() => {
                    if (selectedIndex !== idx) setSelectedIndex(idx);
                  }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyFileMention(entry);
                  }}
                >
                  <DesktopIcon name={entry.isDir ? "folder" : "file-code"} size="xs" />
                  <span className="ls-composer-popup-path" title={entry.relativePath}>
                    {entry.relativePath}
                  </span>
                </button>
              ))}
        </div>
      )}

      {headerSlot ? <div className="ls-composer-header">{headerSlot}</div> : null}

      {quotes.length > 0 && (
        <div className="ls-composer-quotes" role="list" aria-label={copy.quotedContentLabel}>
          {quotes.map((quote) => {
            const lineCount = quote.text.split("\n").length;
            return (
              <div
                key={quote.id}
                role="listitem"
                className="ls-composer-quote-card"
                title={quote.text}
              >
                <span className="ls-composer-quote-card__icon" aria-hidden="true">
                  <DesktopIcon name="quote" size="xs" />
                </span>
                <div className="ls-composer-quote-card__body">
                  <span className="ls-composer-quote-card__text">{quote.text}</span>
                  {(quote.source || lineCount > 1) && (
                    <span className="ls-composer-quote-card__meta">
                      {quote.source ? <span>{quote.source}</span> : null}
                      {quote.source && lineCount > 1 ? <span aria-hidden="true">·</span> : null}
                      {lineCount > 1 ? <span>{copy.quotedLinesCount(lineCount)}</span> : null}
                    </span>
                  )}
                </div>
                <div className="ls-composer-quote-card__actions">
                  {onExpandQuote ? (
                    <Tooltip content={copy.insertQuoteAsText}>
                      <button
                        type="button"
                        className="ls-composer-quote-card__btn"
                        aria-label={copy.insertQuoteAsText}
                        disabled={disabled}
                        onClick={() => onExpandQuote(quote.id)}
                      >
                        <DesktopIcon name="edit" size="xs" />
                      </button>
                    </Tooltip>
                  ) : null}
                  {onRemoveQuote ? (
                    <Tooltip content={copy.removeQuote}>
                      <button
                        type="button"
                        className="ls-composer-quote-card__btn"
                        aria-label={copy.removeQuote}
                        disabled={disabled}
                        onClick={() => onRemoveQuote(quote.id)}
                      >
                        <DesktopIcon name="close" size="xs" />
                      </button>
                    </Tooltip>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(attachments.length > 0 || pastedBlocks.length > 0) && (
        <div className="ls-composer-attachments">
          {pastedBlocks.map((block) => (
            <span key={block.id} className="ls-attachment-pill">
              <DesktopIcon name="file-text" size="xs" />
              <span className="ls-attachment-pill__name">
                {t("desktop.composer.pastedBlock", { lines: block.lines })}
              </span>
              <button
                type="button"
                className="ls-attachment-expand"
                onClick={() => onExpandPastedBlock(block.id)}
              >
                {t("desktop.composer.expandPasted")}
              </button>
              <button
                type="button"
                className="ls-attachment-remove"
                aria-label={t("desktop.composer.removeQueued")}
                onClick={() => onRemovePastedBlock(block.id)}
              >
                <DesktopIcon name="close" size="xs" />
              </button>
            </span>
          ))}

          {attachments.map((item) => (
            <span key={item.id} className="ls-attachment-pill" title={item.name}>
              {item.previewUrl ? (
                <button
                  type="button"
                  className="ls-attachment-preview-trigger"
                  onClick={() => setPreviewAttachment({ src: item.previewUrl!, alt: item.name })}
                >
                  <img src={item.previewUrl} alt={item.name} className="ls-attachment-thumb" />
                  <span className="ls-attachment-pill__name">{item.name}</span>
                </button>
              ) : (
                <>
                  <DesktopIcon name={item.isImage ? "image" : "paperclip"} size="xs" />
                  <span className="ls-attachment-pill__name">{item.name}</span>
                </>
              )}
              <button
                type="button"
                className="ls-attachment-remove"
                aria-label={t("desktop.composer.removeQueued")}
                onClick={() => onRemoveAttachment(item.id)}
              >
                <DesktopIcon name="close" size="xs" />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Native contextmenu is intentionally untouched so macOS/Windows Cut/Copy/Paste/Spellcheck work natively. */}
      <textarea
        ref={textareaRef}
        className="ls-composer-textarea"
        aria-label={textareaAriaLabel}
        aria-controls={popupCount > 0 ? listboxId : undefined}
        aria-expanded={popupCount > 0 || undefined}
        aria-activedescendant={activeOptionId}
        placeholder={dragging ? copy.dropFilesHint : placeholder}
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        rows={2}
        onChange={(e) => {
          resetHistoryBrowse();
          onChange(e.target.value);
          setCaretOffset(e.target.selectionStart ?? e.target.value.length);
          setDismissedPopupKey(null);
        }}
        onSelect={(e) => {
          setCaretOffset(e.currentTarget.selectionStart ?? value.length);
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
      />

      <div className="ls-composer-footer">
        <div className="ls-composer-chips">
          <Tooltip content={t("desktop.composer.attachFile")}>
            <IconButton
              icon="paperclip"
              size="icon-sm"
              label={t("desktop.composer.attachFile")}
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
            />
          </Tooltip>
          {leftControls}
        </div>
        <div className="ls-composer-actions">{rightControls}</div>
      </div>
      <ImageLightboxDialog
        image={previewAttachment}
        onClose={() => setPreviewAttachment(null)}
      />
    </div>
  );
}
