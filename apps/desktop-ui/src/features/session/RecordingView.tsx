import { DownloadSizeLimitError, downloadFile, downloadName, MAX_RECORDING_BYTES, transcriptCopy } from "@linkshell/client-core";
import { useCallback, useEffect, useState } from "react";
import { useI18n, type Connection } from "@/core";
import { DesktopIcon } from "@/icons";
import { IconButton } from "@/primitives";
import { openFileInInspector } from "./session-helpers";
import "./RecordingView.css";

interface RecordingProps {
  connection: Connection;
  sessionId?: string;
  label?: string;
  path: string;
  mime: string;
}

/** An explicit Markdown media reference can name a recording on the host.
 * Never probe neighboring files or download movies while scrolling. */
export function RecordingView({ connection, sessionId, label, path, mime }: RecordingProps) {
  const copy = transcriptCopy(useI18n().locale);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState<string>();
  const [percent, setPercent] = useState(0);
  const [failure, setFailure] = useState<"videoFailed" | "videoTooLarge" | "videoUnsupported">();
  const name = label || downloadName(path);
  const fail = useCallback((reason: NonNullable<typeof failure>) => {
    setFailure(reason);
    setOpen(false);
    setUrl(undefined);
  }, []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    const parts: BlobPart[] = [];
    let objectUrl: string | undefined;
    void downloadFile(connection.link, path, chunk => { parts.push(chunk.slice()); }, {
      signal, maxBytes: MAX_RECORDING_BYTES,
      onProgress: ({ received, total }) => setPercent(Math.floor(100 * received / Math.max(total, 1))),
    }).then(() => {
      if (signal.aborted) return;
      objectUrl = URL.createObjectURL(new Blob(parts, { type: mime }));
      parts.length = 0;
      setUrl(objectUrl);
    }).catch(error => {
      if (!signal.aborted) fail(error instanceof DownloadSizeLimitError ? "videoTooLarge" : "videoFailed");
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [open, connection.link, mime, path, fail]);

  const format = label ? path.split(".").pop()?.toUpperCase() : null;
  const action = open ? (url ? copy.closePreview : copy.cancel) : failure ? copy.retry : copy.video;
  return (
    <span className="ls-recording">
      <span className="ls-recording-actions">
        <button type="button" className="ls-recording-toggle" aria-expanded={open}
          aria-label={`${action} · ${name}`} title={action}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            setFailure(undefined);
            setUrl(undefined);
            setPercent(0);
            setOpen(!open);
          }}>
          <span className="ls-recording-icon">
            <DesktopIcon name={open ? "close" : failure ? "refresh" : "play"} size="sm" />
          </span>
          <span className="ls-recording-name">{name}</span>
          <span className="ls-recording-meta">{open ? (url ? copy.closePreview : `${percent}%`) : failure ? copy.retry : format}</span>
        </button>
        <IconButton icon="external-link" label={`${copy.openFile} · ${name}`} tooltip={path}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            openFileInInspector(connection.computer.key, sessionId, path);
          }} />
      </span>
      {failure && <span role="status">{copy[failure]}</span>}
      {open && url && <video src={url} controls playsInline preload="metadata"
        aria-label={name} onClick={event => event.stopPropagation()} onError={() => fail("videoUnsupported")} />}
    </span>
  );
}
