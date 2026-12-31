import { memo, useCallback, useEffect, useMemo, useState, type JSX } from "react";
import {
  subagentDisplay,
  subagentKey,
  subagentStatus,
  userMessageText,
  type SessionView,
  type SubagentPhase,
  type TimelineItem,
  type ToolItem,
} from "@linkshell/client-core";
import type { SubagentInfo } from "@linkshell/wire";
import { DesktopIcon, SubagentGlyph } from "../../icons";
import { Badge, Button, CollapsibleLog, useDialogs } from "../../primitives";
import { MarkdownView } from "../session/MarkdownView";
import { ImageLightboxDialog, type LightboxImage } from "../session/ImageLightboxDialog";
import { useInspectorI18n } from "./i18n-inspector";
import { openSubagentInInspector } from "./inspector-tabs-store";
import type { InspectorSessionActions } from "./use-inspector-connection";
import "./SubagentTabPanel.css";

const SUBAGENT_PHASE_COPY = {
  running: "subagentRunningStatus",
  paused: "subagentPausedStatus",
  completed: "subagentDoneStatus",
  failed: "subagentFailedStatus",
  stopped: "subagentStoppedStatus",
  unknown: "subagentUnknownStatus",
} as const satisfies Record<SubagentPhase, string>;

/** "1m 05s": the timeline's live row says turn time the same way. */
function formatClock(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return `${mins}m ${String(totalSec % 60).padStart(2, "0")}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

const MAX_SUBAGENT_OUTPUT_LINES = 120;
const MAX_SUBAGENT_OUTPUT_CHARS = 24_000;

interface SubagentTabPanelProps {
  computerKey?: string;
  sessionId?: string;
  cwd?: string;
  toolCallId: string;
  fallbackTitle?: string;
  parentView?: SessionView;
  subagentViews: Record<string, SessionView>;
  subagents: readonly SubagentInfo[];
  actions?: InspectorSessionActions;
}

function findToolInView(view: SessionView | undefined, toolCallId: string): ToolItem | undefined {
  if (!view) return undefined;
  const indexed = view.index?.[toolCallId];
  if (indexed !== undefined) {
    const candidate = view.items[indexed];
    if (candidate?.kind === "tool" && candidate.id === toolCallId) {
      return candidate;
    }
  }
  for (const entry of view.items) {
    if (entry.kind !== "tool") continue;
    if (entry.id === toolCallId) return entry;
    if (entry.sub) {
      const nested = findToolInView(entry.sub, toolCallId);
      if (nested) return nested;
    }
  }
  return undefined;
}

const SubagentToolLogRow = memo(function SubagentToolLogRow({
  item,
  outputText,
  statusIcon,
  showFullLabel,
}: {
  item: ToolItem;
  outputText: string;
  statusIcon: "alert-circle" | "check-circle" | "spinner";
  showFullLabel: (lines: number) => string;
}) {
  const [opened, setOpened] = useState(false);
  const [expandedAll, setExpandedAll] = useState(false);

  const preview = useMemo(() => {
    if (!opened) return null;
    if (expandedAll) return { text: outputText, truncated: false, totalLines: 0 };
    const lines = outputText.split("\n");
    const needsTrim =
      lines.length > MAX_SUBAGENT_OUTPUT_LINES || outputText.length > MAX_SUBAGENT_OUTPUT_CHARS;
    if (!needsTrim) return { text: outputText, truncated: false, totalLines: lines.length };
    const tail = lines.slice(-MAX_SUBAGENT_OUTPUT_LINES).join("\n");
    const clipped =
      tail.length > MAX_SUBAGENT_OUTPUT_CHARS
        ? tail.slice(-MAX_SUBAGENT_OUTPUT_CHARS)
        : tail;
    return { text: clipped, truncated: true, totalLines: lines.length };
  }, [opened, expandedAll, outputText]);

  return (
    <CollapsibleLog
      title={
        <span className="ls-subagent-log-title">
          <DesktopIcon name={statusIcon} size="xs" />
          <span className="ls-truncate">{item.title}</span>
        </span>
      }
      logText={outputText}
      onOpenChange={setOpened}
    >
      {preview ? (
        <>
          {preview.truncated ? (
            <button
              type="button"
              className="ls-subagent-output-expand"
              onClick={() => setExpandedAll(true)}
            >
              {showFullLabel(preview.totalLines)}
            </button>
          ) : null}
          <pre tabIndex={0} className="ls-collapsible-log__pre">
            {preview.text}
          </pre>
        </>
      ) : null}
    </CollapsibleLog>
  );
});

const SubagentTimelineRow = memo(function SubagentTimelineRow({
  item,
  computerKey,
  sessionId,
  cwd,
  showFullLabel,
  onOpenImage,
}: {
  item: TimelineItem;
  computerKey?: string;
  sessionId?: string;
  cwd?: string;
  showFullLabel: (lines: number) => string;
  onOpenImage: (src: string, alt: string) => void;
}): JSX.Element | null {
  const { locale } = useInspectorI18n();
  if (item.kind === "user") {
    const text = userMessageText(item.blocks).trim();
    if (!text) return null;
    return (
      <div className="ls-subagent-turn ls-subagent-turn--user">
        <div className="ls-subagent-turn__text">{text}</div>
      </div>
    );
  }

  if (item.kind === "agent") {
    if (!item.text.trim()) return null;
    return (
      <div className="ls-subagent-turn ls-subagent-turn--agent">
        <MarkdownView
          text={item.text}
          streaming={item.streaming}
          computerKey={computerKey}
          sessionId={sessionId}
          cwd={cwd}
          onOpenImage={onOpenImage}
        />
      </div>
    );
  }

  if (item.kind === "thought") {
    if (!item.text.trim()) return null;
    return (
      <div className="ls-subagent-thought">
        <DesktopIcon name="sparkles" size="xs" />
        <span>{item.text}</span>
      </div>
    );
  }

  if (item.kind === "tool") {
    const subDetail = item.detail?.type === "subagent" ? item.detail : undefined;
    if (subDetail && (subDetail.action ?? "spawn") === "spawn") {
      const childStatus = subagentStatus(item);
      const childRunning = childStatus.live;
      const childFailed = childStatus.phase === "failed";
      const childTitle = subagentDisplay({ name: subDetail.name, agentType: subDetail.agentType, title: item.title }, locale).title;
      const childSteps = item.sub?.items.filter((child) => child.kind === "tool").length ?? 0;
      const childIcon = childFailed
        ? "alert-circle"
        : childRunning
          ? "spinner"
          : "check-circle";
      return (
        <button
          type="button"
          className="ls-subagent-tool ls-subagent-tool--nested"
          data-status={childFailed ? "failed" : childRunning ? "in_progress" : "completed"}
          disabled={!computerKey || !sessionId}
          onClick={() => {
            if (!computerKey || !sessionId) return;
            openSubagentInInspector(computerKey, sessionId, {
              toolCallId: item.id,
              title: childTitle,
              agent: subDetail.agentType,
            });
          }}
        >
          <SubagentGlyph sessionId={sessionId} toolCallId={item.id} size="sm" />
          <span className="ls-subagent-tool__text">
            <span className="ls-subagent-tool__title ls-truncate">{childTitle}</span>
            {subDetail.task ? (
              <span className="ls-subagent-tool__task ls-truncate">{subDetail.task}</span>
            ) : null}
          </span>
          {childSteps > 0 ? (
            <span className="ls-subagent-tool__steps" data-tabular="">
              {childSteps}
            </span>
          ) : null}
          <DesktopIcon name={childIcon} size="xs" />
          <DesktopIcon name="chevron-right" size="xs" />
        </button>
      );
    }
    const done = item.status === "completed";
    const failed = item.status === "failed";
    const outputText = item.output.trim();
    const statusIcon = failed
      ? "alert-circle"
      : done
        ? "check-circle"
        : "spinner";

    if (outputText) {
      return (
        <SubagentToolLogRow
          item={item}
          outputText={outputText}
          statusIcon={statusIcon}
          showFullLabel={showFullLabel}
        />
      );
    }

    return (
      <div className="ls-subagent-tool" data-status={item.status}>
        <div className="ls-subagent-tool__head">
          <DesktopIcon name={statusIcon} size="xs" />
          <span className="ls-subagent-tool__title ls-truncate">
            {item.title}
          </span>
        </div>
      </div>
    );
  }

  if (item.kind === "error") {
    return (
      <div className="ls-subagent-error" role="alert">
        <DesktopIcon name="alert-circle" size="xs" />
        <span>{item.message}</span>
      </div>
    );
  }

  return null;
});

export function SubagentTabPanel({
  computerKey,
  sessionId,
  cwd,
  toolCallId,
  fallbackTitle,
  parentView,
  subagentViews,
  subagents,
  actions,
}: SubagentTabPanelProps): JSX.Element {
  const { ti, locale } = useInspectorI18n();
  const dialogs = useDialogs();
  const [cancelling, setCancelling] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const openImage = useCallback((src: string, alt: string) => setLightboxImage({ src, alt }), []);

  // The computer could not give this agent's own transcript: say so instead of "syncing" forever.
  const [unreadable, setUnreadable] = useState(false);
  useEffect(() => {
    setUnreadable(false);
    if (!sessionId || !toolCallId || !actions) return undefined;
    let closed = false;
    // Offline or an older host: the tab still shows what the parent session recorded.
    actions
      .openSubagent(toolCallId)
      .then((opened) => {
        if (!closed && opened === false) setUnreadable(true);
      })
      .catch(() => {
        if (!closed) setUnreadable(true);
      });
    return () => {
      closed = true;
      actions.closeSubagent(toolCallId);
    };
  }, [actions, sessionId, toolCallId]);

  const spawnedTool = useMemo(
    () => findToolInView(parentView, toolCallId),
    [parentView, toolCallId],
  );

  const info = useMemo(
    () => subagents.find((s) => s.toolCallId === toolCallId),
    [subagents, toolCallId],
  );

  const openedView = sessionId
    ? subagentViews[subagentKey(sessionId, toolCallId)]
    : undefined;

  const liveSubView = useMemo(() => {
    if (openedView) {
      const rootTool = findToolInView(openedView, toolCallId);
      if (rootTool?.sub) {
        return rootTool.sub;
      }
      return openedView;
    }
    return spawnedTool?.sub;
  }, [openedView, spawnedTool, toolCallId]);

  const detail =
    spawnedTool?.detail?.type === "subagent" ? spawnedTool.detail : undefined;
  // The rule the timeline card and the phone use; the opened transcript's own turn counts too.
  const status = spawnedTool
    ? subagentStatus(
        liveSubView?.turnActive && !spawnedTool.sub?.turnActive
          ? { ...spawnedTool, sub: liveSubView }
          : spawnedTool,
        info,
      )
    : info
      ? subagentStatus(
          { kind: "tool", id: toolCallId, title: "", toolKind: "other", status: liveSubView?.turnActive ? "in_progress" : "completed", content: [], output: "", ts: info.startedAt },
          info,
        )
      : undefined;
  const isRunning = status?.live ?? liveSubView?.turnActive === true;
  const isFailed = status?.phase === "failed";
  const phase = status?.phase ?? (isRunning ? "running" : "completed");
  const model = detail?.model;
  const startedAt = info?.startedAt ?? spawnedTool?.ts;
  const lastStep = (liveSubView?.items ?? []).reduce(
    (latest, it) => Math.max(latest, it.kind === "tool" ? (it.endedTs ?? it.ts) : it.ts),
    0,
  );
  const endedAt = info?.endedAt ?? Math.max(spawnedTool?.endedTs ?? 0, lastStep);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isRunning || startedAt === undefined) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning, startedAt]);
  // Its clock stops when it ends.
  const elapsedMs = startedAt === undefined ? 0 : Math.max(0, (isRunning ? now : endedAt) - startedAt);
  const parentInfo = useMemo(
    () =>
      info?.parentToolCallId
        ? subagents.find((s) => s.toolCallId === info.parentToolCallId)
        : undefined,
    [info?.parentToolCallId, subagents],
  );

  const display = subagentDisplay(
    { name: info?.name || detail?.name, agentType: info?.agentType || detail?.agentType, title: fallbackTitle },
    locale,
  );
  const title = display.title;
  const parentTitle = subagentDisplay({ name: parentInfo?.name, agentType: parentInfo?.agentType }, locale, "parent").title;
  const meta = [display.role, model].filter(Boolean).join(" · ");

  const taskSummary = info?.task || detail?.task;
  const nativeSessionId = info?.nativeSessionId ?? detail?.nativeSessionId;
  const canCancel = Boolean(
    isRunning &&
      (info?.canCancel ?? detail?.canCancel) &&
      nativeSessionId &&
      actions,
  );

  const handleCancel = async () => {
    if (!nativeSessionId || !actions || cancelling) return;
    setCancelling(true);
    try {
      await actions.cancelSubagent(nativeSessionId);
    } catch (err) {
      await dialogs.alert(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelling(false);
    }
  };

  const showFullLabel = useMemo(
    () => (lines: number) => ti("showFullOutput", { lines }),
    [ti],
  );

  const visibleItems = useMemo(() => {
    const items = liveSubView?.items ?? [];
    return items.filter((it) => {
      if (it.kind === "tool" && it.id === toolCallId) return false;
      if (it.kind === "user") return userMessageText(it.blocks).trim().length > 0;
      if (it.kind === "agent" || it.kind === "thought") return it.text.trim().length > 0;
      return it.kind === "tool" || it.kind === "error";
    });
  }, [liveSubView?.items, toolCallId]);

  return (
    <div
      className="ls-subagent-panel inspector-panel-fill"
      data-testid={`subagent-tab-panel-${toolCallId}`}
    >
      <div className="ls-subagent-panel__head inspector-subbar">
        <div className="ls-subagent-panel__title-wrap">
          {info?.parentToolCallId && computerKey && sessionId ? (
            <Button
              className="ls-subagent-panel__back"
              title={parentTitle}
              size="xs"
              variant="ghost"
              onClick={() => {
                openSubagentInInspector(computerKey, sessionId, {
                  toolCallId: info.parentToolCallId!,
                  title: parentTitle,
                  agent: parentInfo?.agentType,
                });
              }}
            >
              ← {parentTitle}
            </Button>
          ) : null}
          <SubagentGlyph
            sessionId={sessionId}
            toolCallId={toolCallId}
            size="md"
          />
          <span className="ls-subagent-panel__title ls-truncate">{title}</span>
          <Badge
            variant="tag"
            tone={isFailed ? "danger" : phase === "running" ? "running" : "neutral"}
            dot={phase === "running" ? "running" : undefined}
          >
            {ti(SUBAGENT_PHASE_COPY[phase])}
          </Badge>
          {meta ? <span className="ls-subagent-panel__meta ls-subagent-panel__meta--role" title={meta}>{meta}</span> : null}
          {elapsedMs >= 1000 ? (
            <span className="ls-subagent-panel__meta">
              {ti(isRunning ? "subagentElapsedRunning" : "subagentElapsedDone", { time: formatClock(elapsedMs) })}
            </span>
          ) : null}
        </div>

        {canCancel ? (
          <Button
            size="xs"
            variant="secondary"
            leadingIcon="stop-square"
            loading={cancelling}
            onClick={() => {
              void handleCancel();
            }}
          >
            {ti("subagentStopAction")}
          </Button>
        ) : null}
      </div>

      <div className="ls-subagent-panel__body inspector-panel-scroll">
        {taskSummary ? (
          <div className="ls-subagent-panel__task">{taskSummary}</div>
        ) : null}

        {visibleItems.length > 0 ? (
          <div className="ls-subagent-panel__stream">
            {visibleItems.map((it) => (
              <SubagentTimelineRow
                key={it.id}
                item={it}
                computerKey={computerKey}
                sessionId={sessionId}
                cwd={cwd}
                showFullLabel={showFullLabel}
                onOpenImage={openImage}
              />
            ))}
          </div>
        ) : (
          <div className="ls-subagent-panel__empty">
            {unreadable && !isRunning ? ti("subagentNoLogs") : ti("subagentEmptyLogs")}
          </div>
        )}
      </div>
      <ImageLightboxDialog
        image={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
}
