import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import {
  mermaidSvgToDataUri,
  peekMermaidSvg,
  renderMermaidSvg,
  type MermaidTheme,
  type RenderedMermaidSvg,
} from "@linkshell/client-core";
import { renderHighlightedTokens, useHighlight } from "@/core";
import { DesktopIcon } from "@/icons";
import { CopyButton, usePrimitiveLabels } from "@/primitives";
import { getResolvedTheme } from "@/theme";
import {
  ImageLightboxDialog,
  downloadImageFile,
  type LightboxImage,
} from "./ImageLightboxDialog";
import "./MermaidBlock.css";

const themeListeners = new Set<() => void>();
let themeObserverInstalled = false;

function notifyThemeListeners(): void {
  for (const listener of themeListeners) listener();
}

function ensureThemeObservers(): void {
  if (themeObserverInstalled || typeof window === "undefined") return;
  themeObserverInstalled = true;
  if (typeof MutationObserver === "function" && typeof document !== "undefined") {
    const observer = new MutationObserver(notifyThemeListeners);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-mode"],
    });
  }
  if (typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", notifyThemeListeners);
    } else if (typeof media.addListener === "function") {
      media.addListener(notifyThemeListeners);
    }
  }
}

function subscribeTheme(listener: () => void): () => void {
  ensureThemeObservers();
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function useDesktopResolvedTheme(): MermaidTheme {
  return useSyncExternalStore(subscribeTheme, getResolvedTheme, () => "light");
}

interface MermaidBlockProps {
  code: string;
  streaming?: boolean;
  onOpenImage?: (src: string, alt: string) => void;
}

/**
 * Renders fenced `mermaid` blocks as crisp, theme-calibrated inline SVG with instant
 * Diagram / Source switching, SVG download, source copy, and full zoom/pan Lightbox preview.
 *
 * While a turn is actively streaming this block, renders syntax-highlighted source with zero
 * partial-syntax error noise; once finished, lazily loads Mermaid v13 and renders immediately.
 */
export const MermaidBlock = memo(function MermaidBlock({
  code,
  streaming = false,
  onOpenImage,
}: MermaidBlockProps) {
  const labels = usePrimitiveLabels();
  const theme = useDesktopResolvedTheme();
  const trimmedCode = useMemo(() => code.replace(/\n$/, ""), [code]);
  const renderKey = `${theme}\0${trimmedCode}`;

  const [mode, setMode] = useState<"diagram" | "source">("diagram");
  const [renderState, setRenderState] = useState<{
    key: string;
    rendered?: RenderedMermaidSvg;
    error?: string;
  } | null>(() => {
    if (streaming || !trimmedCode.trim()) return null;
    const hit = peekMermaidSvg(trimmedCode, { theme });
    return hit ? { key: renderKey, rendered: hit } : null;
  });
  const [localLightbox, setLocalLightbox] = useState<LightboxImage | null>(null);

  const shouldRenderDiagram = !streaming && trimmedCode.trim().length > 0;

  useEffect(() => {
    if (!shouldRenderDiagram) return;
    const hit = peekMermaidSvg(trimmedCode, { theme });
    if (hit) {
      setRenderState((prev) =>
        prev?.key === renderKey && prev.rendered === hit
          ? prev
          : { key: renderKey, rendered: hit },
      );
      return;
    }

    let cancelled = false;
    void renderMermaidSvg(trimmedCode, { theme }).then(
      (rendered) => {
        if (!cancelled) {
          setRenderState({ key: renderKey, rendered });
        }
      },
      (reason: unknown) => {
        if (!cancelled) {
          const message =
            reason instanceof Error && reason.message
              ? reason.message
              : labels.diagramError;
          setRenderState({ key: renderKey, error: message });
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [labels.diagramError, renderKey, shouldRenderDiagram, theme, trimmedCode]);

  const activeState = renderState?.key === renderKey ? renderState : null;
  const cachedHit = shouldRenderDiagram
    ? (activeState?.rendered ?? peekMermaidSvg(trimmedCode, { theme }))
    : undefined;
  const renderError = activeState?.error;

  const showingSource = streaming || mode === "source" || Boolean(renderError);
  const diagramPending = !showingSource && !cachedHit;
  const highlighted = useHighlight(trimmedCode, "mermaid", (showingSource || diagramPending) && !streaming);
  const highlightedFor = useMemo(
    () => (highlighted ? { code: trimmedCode, tokens: highlighted } : undefined),
    [highlighted, trimmedCode],
  );
  const deferred = useDeferredValue(highlightedFor, undefined);
  const tokens = deferred?.code === trimmedCode ? deferred.tokens : undefined;

  const handleOpenPreview = useCallback(() => {
    if (!cachedHit) return;
    const dataUri = mermaidSvgToDataUri(cachedHit, theme);
    const title = labels.diagramPreview;
    if (onOpenImage) {
      onOpenImage(dataUri, `${title}.svg`);
    } else {
      setLocalLightbox({ src: dataUri, alt: `${title}.svg` });
    }
  }, [cachedHit, labels.diagramPreview, onOpenImage, theme]);

  const handleDownloadSvg = useCallback(() => {
    if (!cachedHit) return;
    const dataUri = mermaidSvgToDataUri(cachedHit, theme);
    void downloadImageFile(dataUri, "mermaid-diagram.svg");
  }, [cachedHit, theme]);

  return (
    <div
      className="ls-code-fence ls-mermaid-block"
      data-mermaid-mode={showingSource ? "source" : "diagram"}
      data-mermaid-error={renderError ? "true" : undefined}
    >
      <div className="ls-code-header ls-mermaid-header">
        <div className="ls-mermaid-header__left">
          <span className="ls-code-lang">mermaid</span>
          {diagramPending ? (
            <span className="ls-mermaid-pending-indicator" role="status" aria-label={labels.diagramLoading}>
              <DesktopIcon name="spinner" size="xs" />
            </span>
          ) : null}
          {!streaming && !renderError ? (
            <div className="ls-mermaid-tabs" role="tablist" aria-label="mermaid">
              <button
                type="button"
                role="tab"
                className="ls-mermaid-tab"
                aria-selected={mode === "diagram"}
                data-active={mode === "diagram" ? "true" : undefined}
                onClick={() => setMode("diagram")}
              >
                {labels.diagram}
              </button>
              <button
                type="button"
                role="tab"
                className="ls-mermaid-tab"
                aria-selected={mode === "source"}
                data-active={mode === "source" ? "true" : undefined}
                onClick={() => setMode("source")}
              >
                {labels.source}
              </button>
            </div>
          ) : null}
        </div>
        <div className="ls-code-actions">
          {!showingSource && cachedHit ? (
            <>
              <button
                type="button"
                className="ls-code-wrap-btn"
                aria-label={labels.previewImage}
                title={labels.previewImage}
                onClick={handleOpenPreview}
              >
                <DesktopIcon name="maximize" size="sm" />
              </button>
              <button
                type="button"
                className="ls-code-wrap-btn"
                aria-label={labels.downloadSvg}
                title={labels.downloadSvg}
                onClick={handleDownloadSvg}
              >
                <DesktopIcon name="download" size="sm" />
              </button>
            </>
          ) : null}
          <CopyButton value={trimmedCode} revealOnHover />
        </div>
      </div>

      {renderError && !streaming ? (
        <div className="ls-mermaid-error-bar" role="status" title={renderError}>
          <DesktopIcon name="alert-circle" size="xs" />
          <span>{labels.diagramError}</span>
        </div>
      ) : null}

      {showingSource || diagramPending ? (
        <pre className="ls-code-pre" tabIndex={0}>
          <code>{tokens ? renderHighlightedTokens(tokens) : trimmedCode}</code>
        </pre>
      ) : cachedHit ? (
        <div
          className="ls-mermaid-canvas"
          role="figure"
          aria-label={labels.diagramPreview}
          data-wide={cachedHit.width > 1100 ? "true" : undefined}
          style={
            cachedHit.width > 0 && cachedHit.height > 0
              ? ({
                  "--ls-mermaid-ratio": `${cachedHit.width} / ${cachedHit.height}`,
                  "--ls-mermaid-max-w": `${cachedHit.width}px`,
                } as CSSProperties)
              : undefined
          }
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("a")) return;
            const selection = typeof window !== "undefined" ? window.getSelection() : null;
            if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
              return;
            }
            handleOpenPreview();
          }}
          dangerouslySetInnerHTML={{ __html: cachedHit.svg }}
        />
      ) : null}

      {!onOpenImage && localLightbox ? (
        <ImageLightboxDialog
          image={localLightbox}
          onClose={() => setLocalLightbox(null)}
        />
      ) : null}
    </div>
  );
});
