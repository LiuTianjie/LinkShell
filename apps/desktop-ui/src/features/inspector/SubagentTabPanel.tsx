import { memo, useCallback, useEffect, useMemo, useState, type JSX } from "react";
import {
  subagentKey,
  userMessageText,
  type SessionView,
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

const MAX_SUBAGENT_OUTPUT_LINES = 120;
const MAX_SUBAGENT_OUTPUT_CHARS = 24_000;

export interface SubagentTabPanelProps {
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
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            minInlineSize: 0,
          }}
        >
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
      const childState = subDetail.workflow?.state ?? subDetail.state;
      const childRunning =
        childState === "running" ||
        childState === "paused" ||
        childState === "pending" ||
        (!childState &&
          (item.status === "in_progress" ||
            item.status === "pending" ||
            item.sub?.turnActive === true));
      const childFailed = childState === "failed" || (!childState && item.status === "failed");
      const childTitle = subDetail.name || subDetail.agentType || item.title || "Subagent";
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
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            width: "100%",
            textAlign: "left",
            background: "transparent",
            border: "1px solid var(--ls-border-subtle, rgba(127,127,127,0.18))",
            borderRadius: 8,
            padding: "8px 10px",
            cursor: computerKey && sessionId ? "pointer" : "default",
            color: "inherit",
          }}
        >
          <SubagentGlyph sessionId={sessionId} toolCallId={item.id} size="sm" />
          <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
            <span className="ls-subagent-tool__title ls-truncate" style={{ fontWeight: 500 }}>
              {childTitle}
            </span>
            {subDetail.task ? (
              <span
                className="ls-truncate"
                style={{ fontSize: 12, opacity: 0.72 }}
              >
                {subDetail.task}
              </span>
            ) : null}
          </span>
          {childSteps > 0 ? (
            <span style={{ fontSize: 11, opacity: 0.65, fontVariantNumeric: "tabular-nums" }}>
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
  const { ti } = useInspectorI18n();
  const dialogs = useDialogs();
  const [cancelling, setCancelling] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const openImage = useCallback((src: string, alt: string) => setLightboxImage({ src, alt }), []);

  useEffect(() => {
    if (!sessionId || !toolCallId || !actions) return undefined;
    // Offline or an older host: the tab still shows what the parent session recorded.
    actions.openSubagent(toolCallId).catch(() => undefined);
    return () => {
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
  const subState = info?.state ?? detail?.workflow?.state ?? detail?.state;
  const isRunning = Boolean(
    info?.running ??
      (subState === "running" ||
        subState === "paused" ||
        subState === "pending" ||
        (!subState &&
          (spawnedTool?.status === "in_progress" ||
            spawnedTool?.status === "pending" ||
            spawnedTool?.sub?.turnActive === true ||
            liveSubView?.turnActive === true))),
  );
  const isFailed = Boolean(
    info?.failed ?? (subState === "failed" || spawnedTool?.status === "failed"),
  );
  const parentInfo = useMemo(
    () =>
      info?.parentToolCallId
        ? subagents.find((s) => s.toolCallId === info.parentToolCallId)
        : undefined,
    [info?.parentToolCallId, subagents],
  );

  const title =
    info?.name ||
    detail?.name ||
    info?.agentType ||
    detail?.agentType ||
    fallbackTitle ||
    "Subagent";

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
              size="xs"
              variant="ghost"
              onClick={() => {
                openSubagentInInspector(computerKey, sessionId, {
                  toolCallId: info.parentToolCallId!,
                  title: parentInfo?.name || parentInfo?.agentType || "Parent",
                  agent: parentInfo?.agentType,
                });
              }}
            >
              ← {parentInfo?.name || parentInfo?.agentType || "Parent"}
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
            tone={isFailed ? "danger" : isRunning ? "running" : "ok"}
            dot={isRunning ? "running" : undefined}
          >
            {isFailed
              ? ti("subagentFailedStatus")
              : isRunning
                ? ti("subagentRunningStatus")
                : ti("subagentDoneStatus")}
          </Badge>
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
            {ti("subagentEmptyLogs")}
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
