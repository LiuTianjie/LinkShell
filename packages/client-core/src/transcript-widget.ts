import { mcpName } from "./tool-labels.js";
import type { HostLink } from "./host-link.js";
import type { Locale } from "./i18n.js";
import type { TimelineItem } from "./timeline.js";
import { decodeBase64Utf8, isAppPage, MCP_APP_PROTOCOL } from "./mcp-bridge-core.js";

type Tool = Extract<TimelineItem, { kind: "tool" }>;
export type TranscriptWidget =
  | { type: "visualization"; file: string }
  | { type: "mcp"; item: Tool; server: string; uri: string; connector?: string };
export type TranscriptPart =
  | { type: "text"; text: string }
  | { type: "visualization"; file: string }
  | { type: "pending" };

const DIRECTIVE = "::codex-inline-vis{";
const REFERENCE = "\ue200visualize\ue202";

export function hasVisualization(text: string): boolean {
  return text.includes(DIRECTIVE) || text.includes(REFERENCE);
}

/** Only complete standalone directives outside code fences can address a resource.
 * Keep ordinary Markdown as a single block, even when the example mentions a directive.
 */
export function transcriptParts(text: string, streaming: boolean): TranscriptPart[] | undefined {
  // Hold back a split marker only on the trailing line, and only while streaming.
  const tailMarker = streaming ? text.slice(-24).split("\n").pop()?.trim() ?? "" : "";
  const splitMarker = (tailMarker.startsWith("::codex-") && DIRECTIVE.startsWith(tailMarker)) ||
    (tailMarker.startsWith("\ue200v") && REFERENCE.startsWith(tailMarker));
  if (!splitMarker && !hasVisualization(text)) return undefined;
  const parts: TranscriptPart[] = [];
  let fence = "";
  let offset = 0;
  let cursor = 0;
  for (const line of text.split("\n")) {
    const start = offset;
    offset += line.length + 1;
    const trimmed = line.trim();
    const delimiter = /^(\x60{3,}|~{3,})/.exec(trimmed)?.[1];
    if (fence) {
      if (delimiter && delimiter[0] === fence[0] && delimiter.length >= fence.length && trimmed === delimiter) fence = "";
      continue;
    }
    if (delimiter) {
      fence = delimiter;
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) continue;
    const ref = trimmed.startsWith(REFERENCE);
    if (!ref && !trimmed.startsWith(DIRECTIVE) &&
        !(splitMarker && offset > text.length && trimmed === tailMarker)) continue;
    let file: string | undefined;
    if (ref && trimmed.endsWith("\ue201")) {
      try {
        const payload = JSON.parse(trimmed.slice(REFERENCE.length, -1));
        if (typeof payload?.path === "string") file = payload.path;
      } catch { /* A malformed reference remains ordinary text. */ }
    } else if (!ref) {
      file = /^::codex-inline-vis\{\s*file="([^"\r\n]+)"\s*\}$/.exec(trimmed)?.[1];
    }
    const pending = !file && streaming && offset > text.length;
    if (!file && !pending) continue;
    const before = text.slice(cursor, start);
    if (before.trim()) parts.push({ type: "text", text: before });
    parts.push(file ? { type: "visualization", file } : { type: "pending" });
    cursor = offset;
  }
  if (!parts.length) return undefined;
  const tail = text.slice(cursor);
  if (tail.trim()) parts.push({ type: "text", text: tail });
  return parts;
}

export function mcpTranscriptWidget(item: Tool): TranscriptWidget | undefined {
  if (item.detail?.type !== "mcp" || item.endUnreported) return;
  if (item.status !== "completed" && !(item.status === "failed" && record(item.rawOutput) && item.rawOutput.isError === true)) return;
  const app = item.detail.app;
  if (!app?.resourceUri.startsWith("ui://")) return;
  return { type: "mcp", item, server: item.detail.server, uri: app.resourceUri, connector: app.connector };
}

export const widgetCopy = {
  zh: { localLabel: "仅本地交互", panel: "在侧栏查看", fullscreen: "全屏查看", back: "返回", unavailable: "找不到原应用，请刷新或重新选择", incomplete: "历史记录不完整，无法还原交互内容", view: "查看交互内容", snapshot: "查看应用结果", close: "收起", loading: "正在加载…", failed: "无法加载此会话的交互内容", retry: "重新加载", expand: "放大", shrink: "缩小", local: "仅本地交互，不重新运行工具" },
  en: { localLabel: "Local only", panel: "Open in side panel", fullscreen: "Full screen", back: "Back", unavailable: "App unavailable. Refresh or choose another app.", incomplete: "The saved result is incomplete and cannot be replayed.", view: "View interactive content", snapshot: "View app result", close: "Collapse", loading: "Loading…", failed: "Interactive content unavailable for this session", retry: "Reload", expand: "Expand", shrink: "Shrink", local: "Local interaction only. Tools won't run again." },
  ja: { localLabel: "ローカルのみ", panel: "サイドパネルで表示", fullscreen: "全画面表示", back: "戻る", unavailable: "アプリが見つかりません。更新するか再選択してください", incomplete: "履歴が不完全なため再現できません", view: "インタラクティブ表示", snapshot: "アプリの結果を表示", close: "閉じる", loading: "読み込み中…", failed: "この会話のコンテンツを読み込めません", retry: "再読み込み", expand: "拡大", shrink: "縮小", local: "ローカル操作のみ。ツールは再実行されません" },
};

export function widgetName(widget: TranscriptWidget): string {
  if (widget.type === "visualization") return widget.file.split(/[\\/]/).pop() ?? "";
  const detail = widget.item.detail;
  return mcpName(widget.server, detail?.type === "mcp" ? detail.tool : "").server;
}

// The outer view accepts only a failure signal or a bounded layout hint.
export const WIDGET_FAILED = "linkshell:failed";
export function widgetHeight(data: unknown): number | undefined {
  if (typeof data !== "string" || data.length > 32 || !/^linkshell:height:\d{1,4}$/.test(data)) return;
  return Math.max(56, Math.min(420, Number(data.slice("linkshell:height:".length))));
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function completeResult(item: Tool) {
  const result = item.rawOutput;
  if (!record(result) || result.truncated || result._truncated || !Array.isArray(result.content) ||
      (record(item.rawInput) && item.rawInput._truncated)) return;
  if (result.content.some(entry => record(entry) &&
      (entry.omitted || (record(entry.resource) && entry.resource.omitted)))) return;
  return result;
}

export function canReplayWidget(widget: TranscriptWidget): boolean {
  return widget.type !== "mcp" || !!completeResult(widget.item);
}

/** Both presentations share one fetched document, even when going full screen offline. */
export interface TranscriptPage {
  html(mode: "inline" | "fullscreen"): string;
}

/** A transcript viewer has no Host bridge. The inner sandbox gets only this
 * call's recorded data. Even a widget requesting tools/call cannot run it.
 */
export async function loadTranscriptWidget(
  link: Pick<HostLink, "call">,
  sessionId: string,
  widget: TranscriptWidget,
  locale: Locale,
  theme: "light" | "dark",
  platform: "desktop" | "mobile",
): Promise<TranscriptPage> {
  let html: string;
  let replay = "";
  if (widget.type === "visualization") {
    const page = await link.call("sessions.visualization", { sessionId, file: widget.file }, 15_000);
    html = page.html;
  } else {
    const { item, server, uri, connector } = widget;
    const result = completeResult(item);
    if (!result) throw new Error("Incomplete tool result");
    const data = JSON.stringify({
      input: record(item.rawInput) ? item.rawInput : undefined,
      result: { content: result.content, structuredContent: result.structuredContent, _meta: result._meta, isError: result.isError },
      host: {
        protocolVersion: MCP_APP_PROTOCOL,
        hostInfo: { name: "LinkShell", version: "1" },
        hostCapabilities: {},
        hostContext: { theme, locale, platform },
      },
    }).replaceAll("<", "\\u003c");
    if (data.length > 2 * 1024 * 1024) throw new Error("Oversized tool result");
    const resource = await link.call("mcp.resource", { sessionId, server, uri, connector }, 15_000);
    if (resource.mimeType && !isAppPage(resource.mimeType)) throw new Error("Unsupported resource");
    html = resource.text ?? (resource.blob ? decodeBase64Utf8(resource.blob) : "");
    replay = `<script>
      const snapshot = JSON.parse(${JSON.stringify(data)});
      const send = message => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
      const context = snapshot.host.hostContext;
      context.displayMode = document.documentElement.dataset.mode;
      context.availableDisplayModes = [context.displayMode];
      const size = () => ({ width: innerWidth, height: innerHeight });
      let initialized = false, sent = false, scheduled = false;
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", event => {
        context.theme = event.matches ? "dark" : "light";
        if (initialized) send({ method: "ui/notifications/host-context-changed", params: { theme: context.theme } });
      });
      addEventListener("resize", () => {
        if (!sent || scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
          scheduled = false;
          send({ method: "ui/notifications/host-context-changed", params: { containerDimensions: size() } });
        });
      });
      const deadline = setTimeout(failed, 10000);
      addEventListener("message", event => {
        if (event.source !== frame.contentWindow || event.data?.jsonrpc !== "2.0") return;
        const { id, method } = event.data;
        if (id != null && typeof id !== "number" && typeof id !== "string") return;
        if (method === "ui/initialize" && id != null) {
          initialized = true;
          context.containerDimensions = size();
          send({ id, result: snapshot.host });
        } else if (method === "ui/notifications/initialized" && initialized && !sent) {
          sent = true;
          clearTimeout(deadline);
          if (snapshot.input) send({ method: "ui/notifications/tool-input", params: { arguments: snapshot.input } });
          send({ method: "ui/notifications/tool-result", params: snapshot.result });
        } else if (method === "ui/request-display-mode" && sent && id != null) {
          send({ id, result: { mode: context.displayMode } });
        } else if (method === "ui/notifications/size-changed" && sent) {
          resize(event.data.params?.height);
        } else if (id != null && method) {
          send(method === "ping" ? { id, result: {} } : { id, error: { code: -32601, message: "Read-only transcript" } });
        }
      });
    </script>`;
  }
  if (!html?.trim() || html.length > 1024 * 1024) throw new Error("Invalid widget");
  // A second isolated frame keeps untrusted markup away from WebView's top document.
  // Both layers deny remote scripts, fetches, form submissions, popups and nested embeds.
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'";
  // WebKit can give the inner frame dark text controls but leave its backing
  // document white. Paint the foreground and canvas together in both layers.
  const surface = ":root{color-scheme:light dark;background-color:Canvas;color:CanvasText}";
  const body = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="viewport" content="width=device-width,initial-scale=1"><style>
    @layer defaults {
      ${surface}
      :root{font:14px/1.5 system-ui,sans-serif}body{margin:12px 14px;display:flow-root}*{box-sizing:border-box}
      img,svg,canvas,table{max-width:100%}button,select,input{font:inherit}button{cursor:pointer}td,th{padding:4px 8px}
      :is(main,p,div) + button:not([class],[style]){margin-block-start:10px}
      button:not([class],[style]){
        color:inherit;background:color-mix(in srgb,currentColor 5%,transparent);
        border:1px solid color-mix(in srgb,currentColor 12%,transparent);
        padding:4px 14px;min-height:${platform === "mobile" ? 44 : 30}px;
        border-radius:${platform === "mobile" ? 22 : 6}px;font:500 13px/1.4 system-ui,sans-serif
      }
      button:not([class],[style]):enabled:is(:hover,:active){background:color-mix(in srgb,currentColor 13%,transparent)}
    }
    </style>
    <script>
      addEventListener("DOMContentLoaded", () => {
        let pending, last = 0;
        const measure = () => {
          pending = false;
          const body = document.body;
          const style = getComputedStyle(body);
          const margins = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
          const height = Math.min(1000, Math.ceil(body.getBoundingClientRect().height + margins));
          if (Math.abs(height - last) < 3) return;
          last = height;
          parent.postMessage("linkshell:height:" + height, "*");
        };
        measure();
        setTimeout(() => {
          if (!document.body.innerText.trim() && !document.body.querySelector("img,svg,canvas,video,audio,input,button") &&
              document.body.getBoundingClientRect().height < 1) parent.postMessage("${WIDGET_FAILED}", "*");
        }, 12000);
        new ResizeObserver(() => {
          if (!pending) pending = setTimeout(measure, 100);
        }).observe(document.body);
      });
    </script>${html}`;
  const documentBody = `<meta charset="utf-8"><meta name="referrer" content="no-referrer">
    <meta http-equiv="Content-Security-Policy" content="${policy}; frame-src about:">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${surface}html,body,iframe{width:100%;height:100%;border:0;margin:0;display:block}</style>
    <iframe sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
    <script>
      const frame = document.querySelector("iframe");
      const notify = value => ${platform === "mobile" ? 'window.ReactNativeWebView?.postMessage(value)' : 'parent.postMessage(value, "*")'};
      const failed = () => notify("${WIDGET_FAILED}");
      let pendingHeight, timer, previousHeight;
      function resize(height) {
        if (!Number.isFinite(height) || height <= 0) return;
        pendingHeight = Math.min(420, Math.max(56, Math.ceil(height)));
        if (!timer) timer = setTimeout(() => {
          timer = undefined;
          if (previousHeight !== pendingHeight) notify("linkshell:height:" + pendingHeight);
          previousHeight = pendingHeight;
        }, 80);
      }
      addEventListener("message", event => {
        if (event.source !== frame.contentWindow || typeof event.data !== "string" || event.data.length > 32) return;
        if (event.data === "${WIDGET_FAILED}") failed();
        else if (/^linkshell:height:[0-9]{1,4}$/.test(event.data)) resize(Number(event.data.slice("linkshell:height:".length)));
      });
    </script>
    ${replay}
    <script>frame.srcdoc = ${JSON.stringify(body).replaceAll("<", "\\u003c")};</script>`;
  return { html: mode => `<!doctype html><html data-mode="${mode}">${documentBody}</html>` };
}
