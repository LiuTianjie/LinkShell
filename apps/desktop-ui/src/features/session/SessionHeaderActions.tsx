import { useEffect, useMemo, useState } from "react";
import { emptyView, userMessageText } from "@linkshell/client-core";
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
  Popover,
  PopoverContent,
  PopoverTrigger,
  StatusDot,
  showToast,
  useDialogs,
  usePopoverClose,
} from "@/primitives";
import {
  countActiveSwarmMembers,
  openInspectorTab,
  useSwarmDiscovery,
} from "../inspector";
import { useInspectorI18n } from "../inspector/i18n-inspector";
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
} from "./session-helpers";

type OutlineFilter = "all" | "questions" | "approvals" | "errors";

interface OutlineEntry {
  id: string;
  kind: "question" | "approval" | "error";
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
  const { ti } = useInspectorI18n();
  const dialogs = useDialogs();
  const connection = useSessionConnection(computerKey);
  const sessionKey = sessionKeyOf(computerKey, sessionId);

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
  const viewTurnMode = useClientSelector(
    connection,
    (s) => s.views[sessionId]?.turnMode,
    undefined,
  );
  const hasSwarmSubagent = useClientSelector(
    connection,
    (s) => Boolean(s.subagents[sessionId]?.some((sub) => sub.agentType === "swarm")),
    false,
  );

  const swarmDiscovery = useSwarmDiscovery({
    computerKey,
    sessionId,
    connection,
    online,
    sessionAgent: session?.agent,
    viewTurnMode,
    hasSwarmSubagent,
  });
  const swarmSnapshot = swarmDiscovery.snapshot;
  const swarmActiveCount = countActiveSwarmMembers(swarmSnapshot);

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

  if (!connection || !session) {
    return <div className="ls-session-header-actions" />;
  }

  const isLocal = isLocalDesktopConnection(connection);
  const branchName = session.worktree?.branch ?? gitInfo?.branch;
  const driver = viewDriver ?? session.driver;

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
      {/* Compact 1-click Swarm Board entry when this session has an active or completed Swarm */}
      {swarmSnapshot ? (
        <button
          type="button"
          className="ls-session-swarm-btn"
          data-live={swarmSnapshot.live ? "true" : undefined}
          data-testid="session-header-swarm-btn"
          title={ti("swarmOpenBoardTooltip")}
          aria-label={ti("swarmOpenBoardTooltip")}
          onClick={() =>
            openInspectorTab(
              computerKey,
              sessionId,
              { id: "swarm", kind: "swarm" },
              { openPanel: true },
            )
          }
        >
          <StatusDot
            tone={swarmSnapshot.live ? "ok" : "neutral"}
            size="sm"
          />
          <DesktopIcon name="grid" size="xs" />
          <span>{ti("tabSwarm")}</span>
          {swarmActiveCount > 0 ? (
            <span className="ls-session-swarm-btn__count" data-tabular="">
              {swarmActiveCount}
            </span>
          ) : null}
        </button>
      ) : null}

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
            <MenuItem icon="code" onSelect={() => void openPathWith("cursor")}>
              {copy.openInCursor}
            </MenuItem>
            <MenuItem icon="code" onSelect={() => void openPathWith("vscode")}>
              {copy.openInVsCode}
            </MenuItem>
            <MenuItem icon="code" onSelect={() => void openPathWith("zed")}>
              {copy.openInZed}
            </MenuItem>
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

  const outlineEntries = useMemo<OutlineEntry[]>(() => {
    const list: OutlineEntry[] = [];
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
      } else if (item.kind === "error") {
        list.push({
          id: item.id,
          kind: "error",
          label: item.message,
        });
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
  }, [safeView.items, safeView.permissions]);

  const entries = useMemo(() => {
    if (filter === "all") return outlineEntries;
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
                {entry.kind === "error"
                  ? t("desktop.timeline.outlineErrors")
                  : entry.kind === "approval"
                    ? t("desktop.timeline.outlineApprovals")
                    : t("desktop.timeline.outlineQuestions")}
              </Badge>
              <span className="ls-outline-item__label">{entry.label}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
