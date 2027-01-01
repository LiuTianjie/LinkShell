import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import renderMarkdown, { type Components, type Options as MarkdownOptions } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  HostImageCache,
  isCarouselLanguage,
  isMermaidLanguage,
  parseCarouselSlides,
  recordingMime,
} from "@linkshell/client-core";
import { openExternalUrl } from "@/bridge/desktop-bridge";
import { remarkSafeBreaks } from "@/core/remark-safe-breaks";
import { repairSvgDataUri } from "@/core/svg-repair";
import {
  engine,
  renderHighlightedTokens,
  routerStore,
  useHighlight,
  useMathPlugins,
  useStreamingMarkdownBlocks,
  type Connection,
  type MathPluginBundle,
} from "@/core";
import { CopyButton, Skeleton, StatusDot, usePrimitiveLabels } from "@/primitives";
import { DesktopIcon } from "@/icons";
import {
  inspectorScopeKey,
  inspectorTabsStore,
  openInspectorTab,
  toggleSwarmInspectorTab,
} from "../inspector/inspector-tabs-store";
import { HtmlPreview } from "../inspector/HtmlPreview";
import { useSwarmDiscovery } from "../inspector/swarm-discovery";
import { RecordingView } from "./RecordingView";
import { CopyImageButton, downloadImageFile } from "./ImageLightboxDialog";
import { CarouselBlock } from "./CarouselBlock";
import { MermaidBlock } from "./MermaidBlock";
import { supportsCustomHighlights } from "./session-search";
import {
  basenameOfPath,
  formatFileTargetTooltip,
  openFileInInspector,
  resolveFileHrefTarget,
} from "./session-helpers";
import "./MarkdownView.css";

export const desktopHostImageCache = new HostImageCache();

function peekHostImage(cacheKey: string): string | undefined {
  const hit = desktopHostImageCache.peek(cacheKey);
  return hit ? repairSvgDataUri(hit) : undefined;
}
const DIRECT_IMAGE_URL = /^(?:data:image\/|https?:\/\/|blob:)/i;

const REMARK_PLUGINS = [remarkGfm, remarkSafeBreaks];

/** A windowed timeline unmounts rows that scroll away and mounts them again on the way back;
 * parsing a long answer (GFM tables, KaTeX) again each time is a long frame while scrolling. A
 * finished block is parsed once per rendering context and the element tree reused. Elements are
 * immutable descriptions, so a remount gets fresh component state from the same tree. */
const PARSED_BLOCK_LIMIT = 400;
const parsedBlocks = new Map<string, { deps: readonly unknown[]; element: ReactElement }>();

function sameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

function parseMarkdownBlock(
  options: MarkdownOptions & { children: string },
  deps: readonly unknown[] | null,
): ReactElement {
  if (!deps) return renderMarkdown(options);
  const block = options.children;
  const hit = parsedBlocks.get(block);
  if (hit && sameDeps(hit.deps, deps)) {
    parsedBlocks.delete(block);
    parsedBlocks.set(block, hit);
    return hit.element;
  }
  const element = renderMarkdown(options);
  parsedBlocks.delete(block);
  parsedBlocks.set(block, { deps, element });
  if (parsedBlocks.size > PARSED_BLOCK_LIMIT) {
    const oldest = parsedBlocks.keys().next().value;
    if (oldest !== undefined) parsedBlocks.delete(oldest);
  }
  return element;
}

export function clearParsedMarkdownForTests(): void {
  parsedBlocks.clear();
  autoOpenedSidecarSwarms.clear();
}

export interface SidecarSwarmTarget {
  autoOpen: boolean;
}

const autoOpenedSidecarSwarms = new Set<string>();

/** Parses Antigravity `sidecar://swarm/swarm_board` links (e.g. `?auto_open=false`). */
export function parseSwarmSidecarHref(href: string): SidecarSwarmTarget | null {
  const trimmed = href.trim();
  if (!/^sidecar:\/\/swarm\/swarm_board(?:\/|\?|$)/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return { autoOpen: parsed.searchParams.get("auto_open") === "true" };
  } catch {
    return { autoOpen: false };
  }
}

/**
 * Antigravity-aligned `sidecar://swarm/swarm_board` inline pill.
 * - Appears as an interactive toggle pill only when the session's host supports Swarm and a swarm exists (or is still probing).
 * - Toggles the flat Swarm Inspector tab open/closed on click (per `ui-plugin-navigation` spec).
 * - Respects `?auto_open=false` (never auto-pops on historical messages or manual-open links); only auto-opens once when `auto_open=true` during live streaming.
 */
function SwarmSidecarPill({
  href,
  target,
  streaming,
  computerKey,
  connection,
  sessionId,
  children,
}: {
  href: string;
  target: SidecarSwarmTarget;
  streaming: boolean;
  computerKey?: string;
  connection?: Connection;
  sessionId?: string;
  children: ReactNode;
}) {
  const online = useStore(connection?.store ?? engine.state, (state) =>
    "status" in state ? state.status === "online" : false,
  );
  const discovery = useSwarmDiscovery({
    computerKey: computerKey ?? "",
    sessionId,
    connection,
    online,
    hasSwarmSubagent: Boolean(computerKey && sessionId),
  });
  const inspectorOpen = useStore(routerStore, (s) => s.inspectorOpen);
  const scopeKey = computerKey ? inspectorScopeKey(computerKey, sessionId) : "";
  const activeTabId = useStore(
    inspectorTabsStore,
    (s) => (scopeKey ? s.byScope[scopeKey]?.activeId : undefined),
  );
  const isSwarmOpen = Boolean(inspectorOpen && activeTabId === "swarm");

  const available = Boolean(
    computerKey &&
      sessionId &&
      discovery.status !== "unsupported" &&
      discovery.status !== "none",
  );

  useEffect(() => {
    if (!available || !target.autoOpen || !streaming || !computerKey || !sessionId) return;
    const dedupeKey = `${computerKey}::${sessionId}::${href}`;
    if (autoOpenedSidecarSwarms.has(dedupeKey)) return;
    autoOpenedSidecarSwarms.add(dedupeKey);
    openInspectorTab(
      computerKey,
      sessionId,
      { id: "swarm", kind: "swarm" },
      { openPanel: true },
    );
  }, [available, computerKey, href, sessionId, streaming, target.autoOpen]);

  if (!available || !computerKey || !sessionId) {
    return <span className="ls-sidecar-pill--unavailable">{children}</span>;
  }

  const isLive = Boolean(discovery.snapshot?.live);

  return (
    <button
      type="button"
      className="ls-sidecar-pill"
      data-sidecar="swarm"
      data-testid="swarm-sidecar-pill"
      data-live={isLive ? "true" : undefined}
      data-open={isSwarmOpen ? "true" : undefined}
      aria-pressed={isSwarmOpen}
      onClick={() => {
        toggleSwarmInspectorTab(computerKey, sessionId);
      }}
    >
      <DesktopIcon name="swarm-hive" size="xs" />
      <span>{children}</span>
      {isLive ? <StatusDot tone="running" size="sm" /> : null}
      <DesktopIcon name="chevron-right" size="xs" className="ls-sidecar-pill__chevron" />
    </button>
  );
}

function safeMarkdownUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (/^(?:javascript|vbscript|file-upload):/i.test(trimmed)) return "";
  if (/^data:/i.test(trimmed) && !/^data:image\//i.test(trimmed)) return "";
  return trimmed;
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractPlainText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return "";
}

function highlightTextNodes(node: ReactNode, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return node;

  if (typeof node === "string") {
    const lower = node.toLowerCase();
    const target = needle.toLowerCase();
    let idx = lower.indexOf(target);
    if (idx === -1) return node;
    const parts: ReactNode[] = [];
    let cursor = 0;
    let key = 0;
    while (idx !== -1) {
      if (idx > cursor) {
        parts.push(node.slice(cursor, idx));
      }
      parts.push(
        <mark key={key++} className="ls-search-mark">
          {node.slice(idx, idx + target.length)}
        </mark>,
      );
      cursor = idx + target.length;
      idx = lower.indexOf(target, cursor);
    }
    if (cursor < node.length) {
      parts.push(node.slice(cursor));
    }
    return parts;
  }

  if (Array.isArray(node)) {
    return Children.map(node, (child) => highlightTextNodes(child, needle));
  }

  if (isValidElement<{ children?: ReactNode }>(node)) {
    if (node.props.children === undefined) return node;
    return cloneElement(
      node as ReactElement<{ children?: ReactNode }>,
      undefined,
      highlightTextNodes(node.props.children, needle),
    );
  }

  return node;
}

function extractCellText(node: Node): string {
  if (node.nodeType === 3 /* Node.TEXT_NODE */) {
    return node.textContent ?? "";
  }
  if (node.nodeType === 1 /* Node.ELEMENT_NODE */) {
    const el = node as Element;
    if (el.tagName === "BR") return " ";
    let out = "";
    for (const child of Array.from(el.childNodes)) {
      out += extractCellText(child);
    }
    return out;
  }
  return "";
}

function extractTableRows(table: HTMLTableElement): string[][] {
  const rows: string[][] = [];
  for (const tr of Array.from(table.querySelectorAll("tr"))) {
    const cells = Array.from(tr.children)
      .filter((cell) => cell.tagName === "TH" || cell.tagName === "TD")
      .map((cell) => extractCellText(cell).replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim());
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

/** Formats an HTML table as Tab-Separated Values so pasting into Excel / Feishu Sheets / Numbers aligns cleanly. */
export function extractTableTsv(table: HTMLTableElement): string {
  return extractTableRows(table)
    .map((row) => row.map((cell) => cell.replace(/\t+/g, " ")).join("\t"))
    .join("\n");
}

/** Formats an HTML table back into standard GFM Markdown (`| a | b |`). */
export function extractTableMarkdown(table: HTMLTableElement): string {
  const rows = extractTableRows(table);
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const normalize = (row: string[]) => {
    const padded = Array.from({ length: width }, (_, i) => (row[i] ?? "").replace(/\|/g, "\\|"));
    return `| ${padded.join(" | ")} |`;
  };
  const header = normalize(rows[0]!);
  const sep = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map(normalize);
  return [header, sep, ...body].join("\n");
}

export function MarkdownTable({ children }: { children: ReactNode }) {
  const labels = usePrimitiveLabels();
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [copiedMode, setCopiedMode] = useState<"tsv" | "md" | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const copyMode = (mode: "tsv" | "md") => {
    const table = tableRef.current;
    if (!table || typeof navigator === "undefined" || !navigator.clipboard) return;
    const text = mode === "tsv" ? extractTableTsv(table) : extractTableMarkdown(table);
    if (!text) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedMode(mode);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setCopiedMode(null);
        timerRef.current = null;
      }, 1200);
    }).catch(() => {});
  };

  return (
    <div className="ls-md-table-shell">
      <div className="ls-md-table-actions">
        <button
          type="button"
          className="ls-md-table-btn"
          data-copied={copiedMode === "tsv" ? "true" : undefined}
          title={labels.copyTable}
          onClick={() => copyMode("tsv")}
        >
          <DesktopIcon name={copiedMode === "tsv" ? "check" : "copy"} size="xs" />
          <span>{copiedMode === "tsv" ? labels.copied : labels.copyTable}</span>
        </button>
        <button
          type="button"
          className="ls-md-table-btn"
          data-copied={copiedMode === "md" ? "true" : undefined}
          title={labels.copyTableMarkdown}
          onClick={() => copyMode("md")}
        >
          <DesktopIcon name={copiedMode === "md" ? "check" : "code"} size="xs" />
          <span>{copiedMode === "md" ? labels.copied : labels.copyTableMarkdown}</span>
        </button>
      </div>
      <div
        className="ls-md-table-wrap"
        role="region"
        aria-label={labels.tableRegion}
        tabIndex={0}
      >
        <table ref={tableRef}>{children}</table>
      </div>
    </div>
  );
}

interface CodeFenceProps {
  connection?: Connection;
  cwd?: string;
  code: string;
  language?: string;
  streaming?: boolean;
  searchQuery?: string;
}

export const CodeFence = memo(function CodeFence({
  connection,
  cwd,
  code,
  language,
  streaming = false,
  searchQuery,
}: CodeFenceProps) {
  const labels = usePrimitiveLabels();
  const [wrapped, setWrapped] = useState(false);
  const [preview, setPreview] = useState(false);
  const canPreview = !streaming && /^html?$/i.test(language ?? "");
  const trimmedCode = code.replace(/\n$/, "");
  // Never disable Shiki syntax highlighting while searching: modern engines highlight matches via
  // `CSS.highlights` with zero DOM mutation, and the legacy fallback walks inside Shiki spans.
  const highlighted = useHighlight(trimmedCode, language, !streaming);
  // On a remount the tokens are already cached, and thousands of coloured spans built inside the
  // mounting commit are a long frame while the reader scrolls. Plain text has the same size, so
  // it goes first and the colours follow in an interruptible render.
  // Tokens carry their own text, so a deferred set left over from other code is never shown.
  const highlightedFor = useMemo(
    () => (highlighted ? { code: trimmedCode, tokens: highlighted } : undefined),
    [highlighted, trimmedCode],
  );
  const deferred = useDeferredValue(highlightedFor, undefined);
  const tokens = deferred?.code === trimmedCode ? deferred.tokens : undefined;
  const fallbackSearchQuery =
    searchQuery?.trim() && !supportsCustomHighlights() ? searchQuery : undefined;

  const rendered = useMemo(() => {
    const base = tokens ? renderHighlightedTokens(tokens) : trimmedCode;
    if (fallbackSearchQuery) {
      return highlightTextNodes(base, fallbackSearchQuery);
    }
    return base;
  }, [fallbackSearchQuery, tokens, trimmedCode]);

  const wrapLabel = wrapped ? labels.unwrapLines : labels.wrapLines;

  return (
    <div className="ls-code-fence">
      <div className="ls-code-header">
        <span className="ls-code-lang">{language || "text"}</span>
        <div className="ls-code-actions">
          {canPreview && (
            <button type="button" className="ls-html-toggle" onClick={() => setPreview(value => !value)}>
              {preview ? labels.source : labels.previewHtml}
            </button>
          )}
          <button
            type="button"
            className="ls-code-wrap-btn"
            hidden={canPreview && preview}
            data-active={wrapped ? "true" : undefined}
            aria-pressed={wrapped}
            aria-label={wrapLabel}
            title={wrapLabel}
            onClick={() => setWrapped((prev) => !prev)}
          >
            <DesktopIcon name="wrap-text" size="sm" />
          </button>
          <CopyButton value={trimmedCode} revealOnHover />
        </div>
      </div>
      {canPreview && preview ? (
        <HtmlPreview connection={connection} cwd={cwd} source={trimmedCode} />
      ) : (
        <pre className="ls-code-pre" data-wrapped={wrapped ? "true" : undefined} tabIndex={0}>
          <code>{rendered}</code>
        </pre>
      )}
    </div>
  );
});

interface MarkdownImageProps {
  src?: string;
  alt?: string;
  computerKey?: string;
  connection?: Connection;
  sessionId?: string;
  cwd?: string;
  onOpenImage?: (src: string, alt: string) => void;
}

/**
 * Renders an image embedded in Markdown (`![alt](src)`). Host paths (`file:///D:/...`,
 * `/path/to/a.gif`, `./_artifacts/a.gif`) are fetched over `fs.read` so Chromium never blocks
 * `file://` resources and remote computers work identically to local ones; GIFs animate natively.
 */
export const desktopHostImageDimensions = new Map<string, { width: number; height: number }>();

function rememberImageDimensions(key: string, width: number, height: number): void {
  if (!(width > 0 && height > 0)) return;
  desktopHostImageDimensions.delete(key);
  desktopHostImageDimensions.set(key, { width, height });
  if (desktopHostImageDimensions.size > 200) {
    const oldest = desktopHostImageDimensions.keys().next().value;
    if (oldest !== undefined) desktopHostImageDimensions.delete(oldest);
  }
}

/** External images the reader chose to load; a row scrolled away and back doesn't ask again. */
const loadedRemoteImages = new Set<string>();

/**
 * An image from another server loads only when asked: an address in agent-written text could carry
 * data out just by being fetched.
 */
function RemoteImage(props: Parameters<typeof ImageEmbed>[0]) {
  const labels = usePrimitiveLabels();
  const [allowed, setAllowed] = useState(() => loadedRemoteImages.has(props.cleanSrc));
  if (allowed) return <ImageEmbed {...props} />;
  let host = props.cleanSrc;
  try { host = new URL(props.cleanSrc).host; } catch { /* Shown as written. */ }
  return (
    <button
      type="button"
      className="ls-md-image-remote"
      title={props.cleanSrc}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        loadedRemoteImages.add(props.cleanSrc);
        setAllowed(true);
      }}
    >
      <DesktopIcon name="download" size="xs" />
      <span className="ls-truncate">{props.alt?.trim() || labels.imageRemote}</span>
      <span className="ls-md-image-remote__host">{host}</span>
    </button>
  );
}

export function MarkdownImage({
  src,
  alt,
  computerKey,
  connection,
  sessionId,
  cwd,
  onOpenImage,
}: MarkdownImageProps) {
  const cleanSrc = typeof src === "string" ? src.trim() : "";
  const isDirect = Boolean(cleanSrc && DIRECT_IMAGE_URL.test(cleanSrc));
  const hostTarget = useMemo(
    () => (!isDirect && cleanSrc ? resolveFileHrefTarget(cleanSrc, cwd) : null),
    [cleanSrc, cwd, isDirect],
  );
  const resolvedConnection =
    connection ?? (computerKey ? engine.connectionForKey(computerKey) : undefined);
  const mime = hostTarget && recordingMime(hostTarget.path);
  if (mime && hostTarget && resolvedConnection) {
    return <RecordingView key={JSON.stringify([resolvedConnection.computer.key, sessionId, hostTarget.path])}
      connection={resolvedConnection} sessionId={sessionId} path={hostTarget.path} label={alt?.trim()} mime={mime} />;
  }
  const Embed = /^https?:\/\//i.test(cleanSrc) ? RemoteImage : ImageEmbed;
  return <Embed cleanSrc={cleanSrc} isDirect={isDirect} hostTarget={hostTarget} resolvedConnection={resolvedConnection}
    alt={alt} computerKey={computerKey} sessionId={sessionId} onOpenImage={onOpenImage} />;
}

function ImageEmbed({ cleanSrc, isDirect, hostTarget, resolvedConnection, alt, computerKey, sessionId, onOpenImage }:
  Pick<MarkdownImageProps, "alt" | "computerKey" | "sessionId" | "onOpenImage"> & {
    cleanSrc: string; isDirect: boolean; hostTarget: ReturnType<typeof resolveFileHrefTarget>; resolvedConnection?: Connection;
  }) {
  const cacheKey =
    hostTarget && resolvedConnection
      ? `${resolvedConnection.computer.key}\0${hostTarget.path}`
      : undefined;

  const labels = usePrimitiveLabels();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [resolvedSrc, setResolvedSrc] = useState<string | undefined>(() =>
    isDirect ? cleanSrc : cacheKey ? peekHostImage(cacheKey) : undefined,
  );
  const [failedMessage, setFailedMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setFailedMessage(null);
    if (isDirect) {
      setResolvedSrc(cleanSrc);
      return;
    }
    if (!hostTarget || !resolvedConnection || !cacheKey) {
      setResolvedSrc(undefined);
      // No host path in the address, or no computer to read it from: say which, the file is not at fault.
      setFailedMessage(cleanSrc ? (hostTarget ? labels.imageLoadFailed : labels.imageBadSource) : null);
      return;
    }
    const hit = desktopHostImageCache.peek(cacheKey);
    if (hit) {
      setResolvedSrc(repairSvgDataUri(hit));
      return;
    }
    setResolvedSrc(undefined);
    let alive = true;
    void desktopHostImageCache
      .load(cacheKey, resolvedConnection.link, hostTarget.path)
      .then(
        (dataUri) => {
          if (alive) setResolvedSrc(repairSvgDataUri(dataUri));
        },
        (reason: unknown) => {
          if (alive) {
            const msg = reason instanceof Error && reason.message ? reason.message : labels.imageLoadFailed;
            setFailedMessage(msg);
          }
        },
      );
    return () => {
      alive = false;
    };
  }, [attempt, cacheKey, cleanSrc, hostTarget, isDirect, labels, resolvedConnection]);

  if (!cleanSrc) return null;

  const label = alt?.trim() || (hostTarget ? basenameOfPath(hostTarget.path) : "图片");
  const dimsKey = cacheKey ?? cleanSrc;
  const cachedDims = desktopHostImageDimensions.get(dimsKey);
  const isDataUri = Boolean(resolvedSrc?.startsWith("data:"));

  if (resolvedSrc && !failedMessage) {
    return (
      <span className="ls-md-image-wrap">
        <img
          ref={imgRef}
          className="ls-md-image"
          src={resolvedSrc}
          alt={label}
          width={cachedDims?.width}
          height={cachedDims?.height}
          loading={isDataUri ? "eager" : "lazy"}
          decoding="async"
          referrerPolicy="no-referrer"
          data-zoomable={onOpenImage ? "true" : undefined}
          onLoad={(event) => {
            const el = event.currentTarget;
            if (el.naturalWidth > 0 && el.naturalHeight > 0) {
              rememberImageDimensions(dimsKey, el.naturalWidth, el.naturalHeight);
            }
          }}
          onClick={
            onOpenImage
              ? (event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onOpenImage(resolvedSrc, label);
                }
              : undefined
          }
          onError={() => {
            setResolvedSrc(undefined);
            // The bytes arrived and are not a picture the engine can draw.
            setFailedMessage(isDirect ? labels.imageLoadFailed : labels.imageUnreadable);
          }}
        />
        <span className="ls-image-hover-actions">
          <CopyImageButton
            src={resolvedSrc}
            imgRef={imgRef}
            className="ls-image-action-copy"
          />
          <button
            type="button"
            className="ls-copy-btn"
            data-size="sm"
            data-icon-only="true"
            aria-label={labels.downloadImage}
            title={labels.downloadImage}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void downloadImageFile(resolvedSrc, label, imgRef.current);
            }}
          >
            <span className="ls-copy-btn__icon" aria-hidden="true">
              <DesktopIcon name="download" size="sm" />
            </span>
          </button>
        </span>
      </span>
    );
  }

  if (failedMessage) {
    return (
      <span className="ls-md-image-state" role="status">
        {hostTarget && computerKey ? (
          <a
            href={`file://${hostTarget.path}`}
            className="ls-md-file-link"
            onClick={(event) => {
              event.preventDefault();
              openFileInInspector(computerKey, sessionId, hostTarget.path, hostTarget.line, hostTarget.endLine);
            }}
          >
            {label}
          </a>
        ) : isDirect && /^https?:\/\//i.test(cleanSrc) ? (
          <a
            href={cleanSrc}
            onClick={(event) => {
              event.preventDefault();
              openExternalUrl(cleanSrc);
            }}
          >
            {label}
          </a>
        ) : (
          <span>{label}</span>
        )}
        <span className="ls-md-image-status" title={cleanSrc}>（{failedMessage}）</span>
        <button
          type="button"
          className="ls-md-image-retry"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setAttempt((value) => value + 1);
          }}
        >
          {labels.retry}
        </button>
      </span>
    );
  }

  const placeholderW = cachedDims ? Math.min(480, cachedDims.width) : 320;
  const placeholderH = cachedDims
    ? Math.min(420, Math.max(80, Math.round((placeholderW * cachedDims.height) / cachedDims.width)))
    : 200;

  return (
    <span className="ls-md-image-wrap" role="status" aria-label={labels.imageLoading}>
      <Skeleton width={placeholderW} height={placeholderH} radius="md" />
    </span>
  );
}

interface MarkdownBlockProps {
  block: string;
  streaming: boolean;
  allowCarousel: boolean;
  mathPlugins: MathPluginBundle | null;
  computerKey?: string;
  connection?: Connection;
  sessionId?: string;
  cwd?: string;
  searchQuery?: string;
  onOpenImage?: (src: string, alt: string) => void;
}

const InsideMarkdownLinkContext = createContext(false);

/** Matches inline-code filenames with optional `:line[-end]` or `#Lline[-Lend]` suffixes. */
const INLINE_CODE_FILE_RE =
  /\.[a-z0-9]{1,8}(?::\d+(?::\d+)?(?:-L?\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?$/i;

function MarkdownInlineCode({
  rawText,
  computerKey,
  sessionId,
  cwd,
  domMarkQuery,
  children,
}: {
  rawText: string;
  computerKey?: string;
  sessionId?: string;
  cwd?: string;
  domMarkQuery?: string;
  children: ReactNode;
}) {
  const insideLink = useContext(InsideMarkdownLinkContext);
  const content = domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children;
  if (insideLink) {
    return <code>{content}</code>;
  }
  const fileTarget = computerKey ? resolveFileHrefTarget(rawText, cwd) : null;
  if (
    fileTarget &&
    computerKey &&
    (rawText.includes("/") || rawText.includes("\\") || INLINE_CODE_FILE_RE.test(rawText))
  ) {
    return (
      <code
        role="button"
        tabIndex={0}
        title={formatFileTargetTooltip(fileTarget, cwd)}
        onClick={() =>
          openFileInInspector(
            computerKey,
            sessionId,
            fileTarget.path,
            fileTarget.line,
            fileTarget.endLine,
          )
        }
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openFileInInspector(
              computerKey,
              sessionId,
              fileTarget.path,
              fileTarget.line,
              fileTarget.endLine,
            );
          }
        }}
      >
        {content}
      </code>
    );
  }
  return <code>{content}</code>;
}

const SingleMarkdownBlock = memo(function SingleMarkdownBlock({
  block,
  streaming,
  allowCarousel,
  mathPlugins,
  computerKey,
  connection,
  sessionId,
  cwd,
  searchQuery,
  onOpenImage,
}: MarkdownBlockProps) {
  // When `CSS.highlights` is available, `TimelineView` paints search matches on text nodes without
  // mutating the DOM or invalidating the Markdown parse cache. Legacy / JSDOM environments keep
  // `<mark className="ls-search-mark">` fallback highlighting.
  const domMarkQuery =
    searchQuery?.trim() && !supportsCustomHighlights() ? searchQuery : undefined;

  const components = useMemo<Components>(
    () => ({
      pre({ children }) {
        return <>{children}</>;
      },
      code({ className, children }) {
        const rawText = String(children ?? "");
        const langMatch = /language-([^\s]+)/.exec(className ?? "");
        const isBlock = Boolean(langMatch) || rawText.includes("\n");
        if (isBlock) {
          if (isMermaidLanguage(langMatch?.[1])) {
            return (
              <MermaidBlock
                code={rawText}
                streaming={streaming}
                onOpenImage={onOpenImage}
              />
            );
          }
          if (allowCarousel && isCarouselLanguage(langMatch?.[1])) {
            const slides = parseCarouselSlides(rawText);
            if (slides.length > 0) {
              return (
                <CarouselBlock
                  slides={slides}
                  renderSlide={(slide) => (
                    <MarkdownView
                      text={slide}
                      allowCarousel={false}
                      computerKey={computerKey}
                      connection={connection}
                      sessionId={sessionId}
                      cwd={cwd}
                      searchQuery={searchQuery}
                      onOpenImage={onOpenImage}
                    />
                  )}
                />
              );
            }
          }
          return (
            <CodeFence
              connection={connection ?? (computerKey ? engine.connectionForKey(computerKey) : undefined)}
              cwd={cwd}
              code={rawText}
              language={langMatch?.[1]}
              streaming={streaming}
              searchQuery={domMarkQuery}
            />
          );
        }
        return (
          <MarkdownInlineCode
            rawText={rawText}
            computerKey={computerKey}
            sessionId={sessionId}
            cwd={cwd}
            domMarkQuery={domMarkQuery}
          >
            {children}
          </MarkdownInlineCode>
        );
      },
      img({ src, alt }) {
        return (
          <MarkdownImage
            src={src}
            alt={alt}
            computerKey={computerKey}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            onOpenImage={onOpenImage}
          />
        );
      },
      a({ href, children }) {
        const safeHref = href ?? "";
        const plainText = extractPlainText(children).trim();
        const swarmTarget = parseSwarmSidecarHref(safeHref);
        const content = domMarkQuery
          ? highlightTextNodes(children, domMarkQuery)
          : children;
        if (swarmTarget) {
          return (
            <SwarmSidecarPill
              href={safeHref}
              target={swarmTarget}
              streaming={streaming}
              computerKey={computerKey}
              connection={connection}
              sessionId={sessionId}
            >
              {content}
            </SwarmSidecarPill>
          );
        }
        const resolvedTarget =
          resolveFileHrefTarget(safeHref, cwd) ??
          (!safeHref ? resolveFileHrefTarget(plainText, cwd) : null);
        const fileTarget = computerKey ? resolvedTarget : null;
        const isExternal = /^(?:https?:|mailto:|tel:)/i.test(safeHref);
        if (!fileTarget && !isExternal) {
          return <span>{content}</span>;
        }
        return (
          <InsideMarkdownLinkContext.Provider value={true}>
            <a
              href={safeHref || (fileTarget ? `file://${fileTarget.path}` : "#")}
              title={fileTarget ? formatFileTargetTooltip(fileTarget, cwd) : undefined}
              className={fileTarget ? "ls-md-file-link" : undefined}
              onClick={(event) => {
                event.preventDefault();
                if (fileTarget && computerKey) {
                  openFileInInspector(
                    computerKey,
                    sessionId,
                    fileTarget.path,
                    fileTarget.line,
                    fileTarget.endLine,
                  );
                  return;
                }
                if (isExternal) {
                  openExternalUrl(safeHref);
                }
              }}
            >
              {content}
            </a>
          </InsideMarkdownLinkContext.Provider>
        );
      },
      table({ children }) {
        return <MarkdownTable>{children}</MarkdownTable>;
      },
      p({ children }) {
        return <p>{domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}</p>;
      },
      li({ children }) {
        return <li>{domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}</li>;
      },
      h1({ children }) {
        return <h1>{domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}</h1>;
      },
      h2({ children }) {
        return <h2>{domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}</h2>;
      },
      h3({ children }) {
        return <h3>{domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}</h3>;
      },
      h4({ children }) {
        return <h4>{domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}</h4>;
      },
      td({ children, style }) {
        const plain = extractPlainText(children).trim();
        const isNumeric =
          plain.length > 0 &&
          /^[+\-−~≈$¥€£]?\d[\d,]*(?:\.\d+)?(?:\s*(?:%|ms|s|m|h|px|KB|MB|GB|TB|B|x|×))?$/i.test(
            plain,
          );
        return (
          <td style={style} data-numeric={isNumeric ? "true" : undefined}>
            {domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}
          </td>
        );
      },
      th({ children, style }) {
        return (
          <th style={style}>
            {domMarkQuery ? highlightTextNodes(children, domMarkQuery) : children}
          </th>
        );
      },
    }),
    [allowCarousel, computerKey, connection, cwd, domMarkQuery, onOpenImage, searchQuery, sessionId, streaming],
  );

  const useMath = Boolean(mathPlugins && block.includes("$$"));

  return useMemo(
    () =>
      parseMarkdownBlock(
        {
          remarkPlugins: useMath ? mathPlugins!.remarkPlugins : REMARK_PLUGINS,
          rehypePlugins: useMath ? mathPlugins!.rehypePlugins : undefined,
          urlTransform: safeMarkdownUrlTransform,
          components,
          children: block,
        },
        // Everything `components` closes over, plus what changes the parse. A streaming tail
        // changes on every delta and is never looked up again.
        streaming
          ? null
          : [allowCarousel, computerKey, connection, cwd, onOpenImage, domMarkQuery, searchQuery, sessionId, useMath ? mathPlugins : null],
      ),
    [allowCarousel, block, components, computerKey, connection, cwd, domMarkQuery, mathPlugins, onOpenImage, searchQuery, sessionId, streaming, useMath],
  );
});

interface MarkdownViewProps {
  text: string;
  streaming?: boolean;
  allowCarousel?: boolean;
  computerKey?: string;
  connection?: Connection;
  sessionId?: string;
  cwd?: string;
  searchQuery?: string;
  onOpenImage?: (src: string, alt: string) => void;
}

export const MarkdownView = memo(function MarkdownView({
  text,
  streaming = false,
  allowCarousel = true,
  computerKey,
  connection,
  sessionId,
  cwd,
  searchQuery,
  onOpenImage,
}: MarkdownViewProps) {
  const { blocks, hasMath, empty } = useStreamingMarkdownBlocks(text, streaming);
  const mathPlugins = useMathPlugins(hasMath);

  if (empty) return null;

  return (
    <div className="ls-markdown">
      {blocks.map((block, index) => {
        const isTail = index === blocks.length - 1;
        return (
          <SingleMarkdownBlock
            key={index}
            block={block}
            streaming={streaming && isTail}
            allowCarousel={allowCarousel}
            mathPlugins={hasMath && block.includes("$$") ? mathPlugins : null}
            computerKey={computerKey}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            searchQuery={searchQuery}
            onOpenImage={onOpenImage}
          />
        );
      })}
    </div>
  );
});
