import { memo, useLayoutEffect, useRef, useState } from "react";
import { canReplayWidget, loadTranscriptWidget, WIDGET_FAILED, widgetCopy, widgetHeight, widgetName, type TranscriptWidget } from "@linkshell/client-core";
import { useI18n, type Connection } from "@/core";
import { getResolvedTheme } from "@/theme";

/** Created only after an explicit open. Scrolling a history never starts a page or tool. */
export const TranscriptWidgetView = memo(function TranscriptWidgetView({ connection, sessionId, widget }: {
  connection: Connection;
  sessionId: string;
  widget: TranscriptWidget;
}) {
  const { locale } = useI18n();
  const copy = widgetCopy[locale];
  const [page, setPage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [large, setLarge] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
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
  if (!canReplayWidget(widget)) return <section className="ls-transcript-widget"><small>{copy.incomplete}</small></section>;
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
      setPage(await loadTranscriptWidget(connection.link, sessionId, widget, locale, getResolvedTheme(), "desktop"));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="ls-transcript-widget">
      <div>
        <button type="button" aria-expanded={!!page} disabled={busy} onClick={() => void toggle()}>
          {busy ? copy.loading : page ? copy.close : failed ? copy.retry : title}
        </button>
        <span>{failed ? copy.failed : widgetName(widget)}</span>
        {page && <button type="button" onClick={() => setLarge(value => !value)}>{large ? copy.shrink : copy.expand}</button>}
      </div>
      {failed && widget.type === "visualization" && <small>{widget.file}</small>}
      {page && (
        <>
          <iframe ref={frame} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={page}
            data-large={large} />
          <small>{copy.local}</small>
        </>
      )}
    </section>
  );
});
