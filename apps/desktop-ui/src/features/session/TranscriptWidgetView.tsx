import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import {
  canReplayWidget, findTool, loadTranscriptWidget, mcpAppKey, mcpTranscriptWidget,
  WIDGET_FAILED, widgetCopy, widgetHeight, widgetName, type TranscriptWidget,
} from "@linkshell/client-core";
import { openInspectorTab } from "../inspector/inspector-tabs-store";
import { useI18n, type Connection } from "@/core";
import { DesktopIcon } from "@/icons";
import { AgentPageFrame, IconButton } from "@/primitives";
import { getResolvedTheme } from "@/theme";
import "./TranscriptWidgetView.css";

/** Tabs hold identifiers only. If history is no longer loaded, never substitute
 * an app from the live catalog or run its entry tool. */
export function TranscriptResultPanel({ connection, sessionId, callId, appKey }: {
  connection: Connection;
  sessionId: string;
  callId: string;
  appKey?: string;
}) {
  const { locale } = useI18n();
  const item = useStore(connection.store, state => {
    const view = state.views[sessionId];
    return view && findTool(view, callId);
  });
  const widget = useMemo(() => item && mcpTranscriptWidget(item), [item]);
  if (widget?.type !== "mcp" || resultAppKey(widget) !== appKey) {
    return <section className="ls-transcript-widget"><small>{widgetCopy[locale].incomplete}</small></section>;
  }
  return <TranscriptWidgetView key={callId} widget={widget} connection={connection} sessionId={sessionId} panel />;
}

function resultAppKey(widget: Extract<TranscriptWidget, { type: "mcp" }>): string {
  const { server, connector, uri, item } = widget;
  return mcpAppKey({ server, connector, resourceUri: uri, tool: item.detail?.type === "mcp" ? item.detail.tool : "" });
}

/** Created only after an explicit open. Scrolling a history never starts a page or tool. */
export const TranscriptWidgetView = memo(function TranscriptWidgetView({ connection, sessionId, widget, panel = false }: {
  connection: Connection;
  sessionId: string;
  widget: TranscriptWidget;
  panel?: boolean;
}) {
  const { locale } = useI18n();
  const copy = widgetCopy[locale];
  const [page, setPage] = useState<string>();
  const [busy, setBusy] = useState(panel);
  const [failed, setFailed] = useState(false);
  const [large, setLarge] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const replayable = canReplayWidget(widget);
  useEffect(() => {
    if (!panel || !replayable) return;
    let cancelled = false;
    setBusy(true);
    setFailed(false);
    setPage(undefined);
    void loadTranscriptWidget(connection.link, sessionId, widget, locale, getResolvedTheme(), "desktop").then(
      result => { if (!cancelled) setPage(result.html("fullscreen")); },
      () => { if (!cancelled) setFailed(true); },
    ).finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [connection, sessionId, widget, locale, panel, replayable]);
  useLayoutEffect(() => {
    if (!page) return;
    const resize = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      if (event.data === WIDGET_FAILED) {
        setPage(undefined);
        setLarge(false);
        setFailed(true);
        return;
      }
      const next = widgetHeight(event.data);
      if (next) frame.current.style.setProperty("--ls-widget-height", `${next}px`);
    };
    window.addEventListener("message", resize);
    return () => window.removeEventListener("message", resize);
  }, [page]);
  if (!replayable) return <section className="ls-transcript-widget"><small>{copy.incomplete}</small></section>;
  const title = widget.type === "mcp" ? copy.snapshot : copy.view;
  const toggle = async () => {
    if (page) {
      setPage(undefined);
      setLarge(false);
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      const result = await loadTranscriptWidget(connection.link, sessionId, widget, locale, getResolvedTheme(), "desktop");
      setPage(result.html(panel ? "fullscreen" : "inline"));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const name = widgetName(widget);
  const action = busy ? copy.loading : page ? copy.close : failed ? copy.retry : title;
  return (
    <section className="ls-transcript-widget" data-panel={panel}>
      {(!panel || !page) && (
        <div className="ls-widget-header">
          <button type="button" className="ls-widget-toggle" aria-expanded={!!page}
            disabled={busy} aria-label={`${action} · ${name}`} title={`${action} · ${name}`} onClick={() => void toggle()}>
            <DesktopIcon name={busy ? "spinner" : widget.type === "mcp" ? "puzzle" : "file-code"} size="md" />
            <span className="ls-widget-name">{name}</span>
            {failed || busy ? <span>{action}</span> : <DesktopIcon name={page ? "chevron-up" : "chevron-down"} size="xs" />}
          </button>
          {page && <span className="ls-widget-local" title={copy.local} aria-label={copy.local}>
            <DesktopIcon name="lock" size="xs" />{copy.localLabel}
          </span>}
          {!panel && widget.type === "mcp" && (
            <IconButton icon="inspector-toggle" label={copy.panel} onClick={() =>
              openInspectorTab(connection.computer.key, sessionId, {
                id: `mcp-result:${widget.item.id}`, kind: "mcp", toolCallId: widget.item.id,
                appId: resultAppKey(widget), title: `${copy.snapshot} · ${widget.server}`,
              })} />
          )}
          {page && <IconButton icon={large ? "minimize" : "maximize"} label={large ? copy.shrink : copy.expand}
            onClick={() => setLarge(value => !value)} />}
        </div>
      )}
      {failed && <small role="status">{copy.failed}</small>}
      {failed && widget.type === "visualization" && <small>{widget.file}</small>}
      {page && (
        <>
          <AgentPageFrame ref={frame} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" html={page}
            data-large={large} />
          {panel && <small><DesktopIcon name="lock" size="xs" />{copy.local}</small>}
        </>
      )}
    </section>
  );
});
