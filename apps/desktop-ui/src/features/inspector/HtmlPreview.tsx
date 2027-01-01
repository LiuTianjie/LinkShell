import { useEffect, useState } from "react";
import { buildHtmlDocument, type FileReadResult, type HtmlDocument } from "@linkshell/client-core";
import type { Connection } from "@/core";
import { useInspectorI18n } from "./i18n-inspector";
import "./HtmlPreview.css";

export function HtmlPreview({ connection, file, source, cwd }: {
  connection?: Connection;
  file?: FileReadResult;
  source?: string;
  cwd?: string;
}) {
  const { t, ti } = useInspectorI18n();
  const [page, setPage] = useState<HtmlDocument>();
  useEffect(() => {
    const controller = new AbortController();
    setPage(undefined);
    void buildHtmlDocument({ link: connection?.link, file, source, cwd, signal: controller.signal }).then(
      result => { if (!controller.signal.aborted) setPage(result); },
      () => { /* Closed while fetching resources. */ },
    );
    return () => controller.abort();
  }, [connection, file, source, cwd]);

  if (!page) return <div className="ls-html-note" role="status">{ti("loading")}</div>;
  return (
    <>
      <iframe sandbox="" title={t("desktop.inspector.preview")} referrerPolicy="no-referrer" srcDoc={page.html} className="ls-file-html-preview" />
      {(page.incomplete || page.scripted) && (
        <div className="ls-html-note" role="status">{ti(page.incomplete ? "htmlMissingAssets" : "htmlScriptsDisabled")}</div>
      )}
    </>
  );
}
