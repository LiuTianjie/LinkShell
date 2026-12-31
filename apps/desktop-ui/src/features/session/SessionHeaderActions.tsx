import { useEffect, useMemo, useState } from "react";
import { emptyView, transcriptAdapter, transcriptCopy, transcriptDocuments, userMessageText } from "@linkshell/client-core";
import type { GitInfo } from "@linkshell/wire";
import {
  confirmAndDeleteSession,
  reportDesktopError,
  resolveTargetPlatform,
  revealInFilesLabel,
  routerStore,
  sessionTitle,
  useActiveDesktopPlatform,
  useI18n,
  useT,
  type Connection,
  type SessionActionDialogs,
} from "@/core";
import { DesktopIcon } from "@/icons";
import {
  Badge,
  Button,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  Popover,
  PopoverContent,
  PopoverTrigger,
  showToast,
  useDialogs,
  usePopoverClose,
} from "@/primitives";
import {
  downloadTextFile,
  formatSessionAsMarkdown,
  isLocalDesktopConnection,
  reportOnFailure,
  sessionKeyOf,
  sessionUiStore,
  useClientSelector,
  useSessionConnection,
  useSessionCopy,
  useSessionUi,
} from "./session-helpers";
import { useInstalledEditors } from "@/core/installed-editors";
import "./SessionHeaderActions.css";

type OutlineFilter = "all" | "questions" | "approvals" | "errors" | "documents";

interface OutlineEntry {
  id: string;
  kind: "question" | "approval" | "error" | "document";
  label: string;
}

interface SessionHeaderActionsProps {
  computerKey: string;
  sessionId: string;
}

export function SessionHeaderActions({
  computerKey,
  sessionId,
}: SessionHeaderActionsProps) {
  const t = useT();
  const { locale } = useI18n();
  const activePlatform = useActiveDesktopPlatform();
  const copy = useSessionCopy();
  const dialogs = useDialogs();
  const connection = useSessionConnection(computerKey);
  const sessionKey = sessionKeyOf(computerKey, sessionId);
  const { transcriptMode = "normal" } = useSessionUi(computerKey, sessionId);
  const words = transcriptCopy(locale);

  const online = useClientSelector(connection, (s) => s.status === "online", false);
  const machinePlatform = useClientSelector(
    connection,
    (s) => s.machine?.platform,
    connection?.computer.machine.platform,
  );
  const session = useClientSelector(
    connection,
    (s) => s.sessions[sessionId],
    undefined,
  );
  const viewDriver = useClientSelector(
    connection,
    (s) => s.views[sessionId]?.driver,
    undefined,
  );

  const [gitInfo, setGitInfo] = useState<GitInfo | undefined>();
  useEffect(() => {
    if (!connection || !online || !session?.cwd) {
      setGitInfo(undefined);
      return;
    }
    let alive = true;
    void connection.store
      .getState()
      .gitInfo(session.cwd)
      .then((info) => {
        if (alive) setGitInfo(info);
      })
      .catch(() => {
        if (alive) setGitInfo(undefined);
      });
    return () => {
      alive = false;
    };
  }, [connection, online, session?.cwd]);

  const [outlineFilter, setOutlineFilter] = useState<OutlineFilter>("all");
  const [outlineOpen, setOutlineOpen] = useState(false);
  const editors = useInstalledEditors();

  if (!connection || !session) {
    return <div className="ls-session-header-actions" />;
  }

  const isLocal = isLocalDesktopConnection(connection);
  const branchName = session.worktree?.branch ?? gitInfo?.branch;
  const driver = viewDriver ?? session.driver;
  const modes = transcriptAdapter(session.agent).modes;

  const openPathWith = async (
    app: "cursor" | "vscode" | "zed" | "reveal" | "terminal",
  ) => {
    try {
      await connection.link.call("desktop.openPath", {
        path: session.cwd,
        app,
      });
    } catch (error) {
      reportDesktopError(error);
    }
  };

  const copyClipboard = async (val: string, toastMessage?: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(val);
    }
    if (toastMessage) {
      showToast({ message: toastMessage, tone: "ok" });
    }
  };

  const handleRename = async () => {
    const next = await dialogs.prompt(
      t("desktop.menu.rename"),
      sessionTitle(session),
    );
    if (next !== null && next.trim()) {
      try {
        await connection.store.getState().rename(session.id, next.trim());
      } catch (error) {
        reportDesktopError(error);
      }
    }
  };

  const handleFork = async (inNewWorktree: boolean) => {
    try {
      const forked = await connection.store
        .getState()
        .forkSession(session.id, { worktree: inNewWorktree });
      routerStore.getState().openSession(computerKey, forked.id);
    } catch (error) {
      reportDesktopError(error);
    }
  };

  const handleExportMarkdown = () => {
    const view = connection.store.getState().views[session.id] ?? emptyView(session.id);
    const title = sessionTitle(session);
    const md = formatSessionAsMarkdown(title, session.cwd, view.items);
    const base = title.replace(/\.md$/i, "") || session.id;
    downloadTextFile(`${base}.md`, md);
    showToast({ message: copy.exportedMarkdownToast, tone: "ok" });
  };

  const handleDelete = async () => {
    const actionDialogs: SessionActionDialogs = {
      confirm: dialogs.confirm,
      prompt: (title, initialValue) => dialogs.prompt(title, initialValue),
      choose: <T extends string>(
        message: string,
        choices: { value: T; label: string; destructive?: boolean }[],
      ) => dialogs.choose(message, choices) as Promise<T | null>,
    };
    try {
      // With the computer named, the action drops the session from history itself: the open
      // page becomes home in place, so Back never returns to what was just deleted.
      await confirmAndDeleteSession(
        session,
        connection.store.getState(),
        actionDialogs,
        locale,
        computerKey,
      );
    } catch (error) {
      reportDesktopError(error);
    }
  };

  return (
    <div className="ls-session-header-actions">
      {/* Handoff takeover action when session is driven by local desktop terminal */}
      {driver === "desktop" && session.agent === "claude" && (
        <Button
          variant="secondary"
          size="sm"
          disabled={!online}
          onClick={() => reportOnFailure(connection.store.getState().takeover(session.id))}
        >
          {t("desktop.composer.takeover")}
        </Button>
      )}

      {/* Turn Outline Popover (`全部 | 提问 | 审批 | 报错`) */}
      <Popover open={outlineOpen} onOpenChange={setOutlineOpen}>
        <PopoverTrigger>
          <button
            type="button"
            data-variant="ghost"
            data-size="icon-sm"
            className="ls-btn"
            aria-label={copy.turnOutlineLabel}
            title={copy.turnOutlineLabel}
          >
            <DesktopIcon name="list-checks" size="sm" />
          </button>
        </PopoverTrigger>
        <PopoverContent placement="bottom-end" className="ls-outline-popover">
          {outlineOpen ? (
            <OutlinePopoverBody
              connection={connection}
              sessionId={sessionId}
              filter={outlineFilter}
              onFilterChange={setOutlineFilter}
              sessionKey={sessionKey}
            />
          ) : null}
        </PopoverContent>
      </Popover>

      {/* Session `•••` Overflow Menu */}
      <Menu
        placement="bottom-end"
        trigger={
          <IconButton
            icon="more-horizontal"
            size="icon-sm"
            label={copy.moreSessionActions}
            title={copy.moreSessionActions}
            hideTooltip
          />
        }
      >
        {modes.length > 1 && (
          <>
            <MenuLabel>{words.view}</MenuLabel>
            <MenuRadioGroup value={transcriptMode} onValueChange={(value) => {
              const mode = modes.find((option) => option === value);
              if (mode) sessionUiStore.getState().setTranscriptMode(sessionKey, mode);
            }}>
              {modes.map((mode) => (
                <MenuRadioItem key={mode} value={mode}>{words[mode]}</MenuRadioItem>
              ))}
            </MenuRadioGroup>
            <MenuSeparator />
          </>
        )}
        <MenuItem
          icon="edit"
          disabled={!online}
          onSelect={() => void handleRename()}
        >
          {t("desktop.menu.rename")}
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          icon="session-fork"
          disabled={!online}
          onSelect={() => void handleFork(false)}
        >
          {t(
            session.worktree
              ? "desktop.menu.forkSameWorktree"
              : "desktop.menu.forkHere",
          )}
        </MenuItem>
        {Boolean(gitInfo) && !session.worktree && (
          <MenuItem
            icon="worktree"
            disabled={!online}
            onSelect={() => void handleFork(true)}
          >
            {t("desktop.menu.forkNewWorktree")}
          </MenuItem>
        )}
        <MenuSeparator />
        {driver === "remote" && (
          <>
            <MenuItem
              icon="terminal"
              disabled={!online}
              onSelect={() => reportOnFailure(connection.store.getState().release(session.id))}
            >
              {t("desktop.composer.releaseToDesktop")}
            </MenuItem>
            <MenuSeparator />
          </>
        )}
        {isLocal && (
          <>
            {editors.includes("cursor") ? (
              <MenuItem icon="code" onSelect={() => void openPathWith("cursor")}>
                {copy.openInCursor}
              </MenuItem>
            ) : null}
            {editors.includes("vscode") ? (
              <MenuItem icon="code" onSelect={() => void openPathWith("vscode")}>
                {copy.openInVsCode}
              </MenuItem>
            ) : null}
            {editors.includes("zed") ? (
              <MenuItem icon="code" onSelect={() => void openPathWith("zed")}>
                {copy.openInZed}
              </MenuItem>
            ) : null}
            <MenuItem icon="folder-open" onSelect={() => void openPathWith("reveal")}>
              {revealInFilesLabel(
                locale,
                resolveTargetPlatform(machinePlatform, activePlatform),
              )}
            </MenuItem>
            <MenuItem icon="terminal" onSelect={() => void openPathWith("terminal")}>
              {copy.openInTerminal}
            </MenuItem>
            <MenuSeparator />
          </>
        )}
        <MenuItem
          icon="search"
          shortcut="Mod+F"
          onSelect={() => sessionUiStore.getState().toggleSearch(sessionKey)}
        >
          {copy.findInSession}
        </MenuItem>
        {branchName && (
          <MenuItem
            icon={session.worktree ? "worktree" : "git-branch"}
            onSelect={() => reportOnFailure(copyClipboard(branchName, copy.branchCopied))}
          >
            {copy.copyBranch}
          </MenuItem>
        )}
        <MenuItem
          icon="copy"
          onSelect={() =>
            reportOnFailure(copyClipboard(sessionTitle(session), copy.titleCopiedToast))
          }
        >
          {t("desktop.menu.copyTitle")}
        </MenuItem>
        <MenuItem
          icon="copy"
          onSelect={() => reportOnFailure(copyClipboard(session.cwd, copy.pathCopiedToast))}
        >
          {t("desktop.menu.copyCwd")}
        </MenuItem>
        <MenuItem
          icon="copy"
          onSelect={() => reportOnFailure(copyClipboard(session.id, copy.idCopiedToast))}
        >
          {t("desktop.menu.copyId")}
        </MenuItem>
        <MenuItem
          icon="download"
          onSelect={handleExportMarkdown}
        >
          {copy.exportMarkdown}
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          icon={session.archived ? "archive-restore" : "archive"}
          disabled={!online}
          onSelect={() =>
            reportOnFailure(connection.store.getState().archive(session.id, !session.archived))
          }
        >
          {t(session.archived ? "desktop.menu.unarchive" : "desktop.menu.archive")}
        </MenuItem>
        <MenuItem
          icon="trash"
          destructive
          disabled={!online || session.state === "running"}
          onSelect={() => void handleDelete()}
        >
          {t("desktop.menu.deletePermanent")}
        </MenuItem>
      </Menu>
    </div>
  );
}

function OutlinePopoverBody({
  connection,
  sessionId,
  filter,
  onFilterChange,
  sessionKey,
}: {
  connection: Connection;
  sessionId: string;
  filter: OutlineFilter;
  onFilterChange: (next: OutlineFilter) => void;
  sessionKey: string;
}) {
  const t = useT();
  const closePopover = usePopoverClose();
  const view = useClientSelector(connection, (s) => s.views[sessionId], undefined);
  const safeView = view ?? emptyView(sessionId);
  const { locale } = useI18n();
  const agent = useClientSelector(connection, (s) => s.sessions[sessionId]?.agent, undefined);
  const adapter = transcriptAdapter(agent);
  const words = transcriptCopy(locale);

  const outlineEntries = useMemo<OutlineEntry[]>(() => {
    const list: OutlineEntry[] = [];
    const documents = transcriptDocuments(safeView.items, adapter, locale);
    for (const item of safeView.items) {
      if (item.kind === "user") {
        const text = userMessageText(item.blocks).trim();
        if (text) {
          list.push({
            id: item.id,
            kind: "question",
            label: text.slice(0, 90),
          });
        }
      } else if (item.kind === "permission-result") {
        list.push({
          id: item.id,
          kind: "approval",
          label: item.title,
        });
      } else if (item.kind === "error" || (item.kind === "tool" && item.status === "failed")) {
        list.push({ id: item.id, kind: "error", label: item.kind === "error" ? item.message : item.title });
      } else {
        const doc = documents.get(item.id);
        if (doc) {
          list.push({ id: item.id, kind: "document", label: [doc.title, doc.subtitle].filter(Boolean).join(" · ") });
        }
      }
    }
    for (const perm of safeView.permissions) {
      list.push({
        id: perm.requestId,
        kind: perm.questions?.length ? "question" : "approval",
        label: perm.title,
      });
    }
    return list;
  }, [adapter, locale, safeView.items, safeView.permissions]);

  const entries = useMemo(() => {
    if (filter === "all") return outlineEntries;
    if (filter === "documents") return outlineEntries.filter(e => e.kind === "document");
    if (filter === "questions") {
      return outlineEntries.filter((e) => e.kind === "question");
    }
    if (filter === "approvals") {
      return outlineEntries.filter((e) => e.kind === "approval");
    }
    return outlineEntries.filter((e) => e.kind === "error");
  }, [filter, outlineEntries]);

  const filters: { id: OutlineFilter; label: string }[] = [
    { id: "all", label: t("desktop.timeline.outlineAll") },
    { id: "questions", label: t("desktop.timeline.outlineQuestions") },
    { id: "approvals", label: t("desktop.timeline.outlineApprovals") },
    { id: "errors", label: t("desktop.timeline.outlineErrors") },
    ...(adapter.turn !== "default" ? [{ id: "documents" as const, label: words.documents }] : []),
  ];

  return (
    <div>
      <div className="ls-outline-filters">
        {filters.map((f) => (
          <Button
            key={f.id}
            size="sm"
            variant={filter === f.id ? "secondary" : "ghost"}
            onClick={() => onFilterChange(f.id)}
          >
            {f.label}
          </Button>
        ))}
      </div>

      <div className="ls-outline-list">
        {entries.length === 0 ? (
          <div className="ls-outline-empty">
            —
          </div>
        ) : (
          entries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="ls-outline-item"
              onClick={() => {
                sessionUiStore.getState().requestScrollToItem(sessionKey, entry.id);
                closePopover?.();
              }}
            >
              <Badge
                tone={
                  entry.kind === "error"
                    ? "danger"
                    : entry.kind === "approval"
                      ? "waiting"
                      : "neutral"
                }
              >
                {entry.kind === "document" ? words.documents : entry.kind === "error"
                  ? t("desktop.timeline.outlineErrors")
                  : entry.kind === "approval"
                    ? t("desktop.timeline.outlineApprovals")
                    : t("desktop.timeline.outlineQuestions")}
              </Badge>
              <span className="ls-outline-item__label" title={entry.label}>{entry.label}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
