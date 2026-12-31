import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type RefObject,
} from "react";
import {
  TransformComponent,
  TransformWrapper,
  type ReactZoomPanPinchContentRef,
} from "react-zoom-pan-pinch";
import { copyImageToClipboard } from "@/core";
import { DesktopIcon } from "@/icons";
import {
  Dialog,
  DialogBody,
  DialogHeader,
  DialogTitle,
  cn,
  usePrimitiveLabels,
} from "@/primitives";
import "./ImageLightboxDialog.css";

type CopyImageStatus = "idle" | "copied" | "failed";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8;

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function inferImageFilename(src: string, alt?: string): string {
  const rawName = Array.from((alt ?? "").trim())
    .map((ch) => (ch.charCodeAt(0) < 32 ? "_" : ch))
    .join("")
    .replace(/[\\/:*?"<>|]+/g, "_");
  const base = rawName.length > 0 ? rawName.slice(0, 80) : "image";
  if (/\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(base)) return base;
  const dataMatch = /^data:image\/([a-z0-9.+-]+);/i.exec(src);
  if (dataMatch) {
    const sub = dataMatch[1]!.toLowerCase();
    const ext = sub === "jpeg" ? "jpg" : sub.startsWith("svg") ? "svg" : sub;
    return `${base}.${ext}`;
  }
  const urlMatch = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(src);
  if (urlMatch && /^(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(urlMatch[1]!)) {
    return `${base}.${urlMatch[1]!.toLowerCase()}`;
  }
  return `${base}.png`;
}

/** Triggers a local browser / Electron file download for any `data:`, `blob:`, or `http(s):` image. */
export async function downloadImageFile(
  src: string,
  alt?: string,
  imgElement?: HTMLImageElement | null,
): Promise<void> {
  if (!src || typeof document === "undefined") return;
  const filename = inferImageFilename(src, alt);
  let href = src;
  let revokeUrl: string | null = null;

  if (!src.startsWith("data:") && !src.startsWith("blob:")) {
    try {
      const response = await fetch(src);
      if (response.ok) {
        const blob = await response.blob();
        href = URL.createObjectURL(blob);
        revokeUrl = href;
      }
    } catch {
      if (imgElement && imgElement.complete && imgElement.naturalWidth > 0) {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = imgElement.naturalWidth;
          canvas.height = imgElement.naturalHeight;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(imgElement, 0, 0);
            href = canvas.toDataURL("image/png");
          }
        } catch {
          // Fall back to direct anchor download.
        }
      }
    }
  }

  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  if (revokeUrl) {
    setTimeout(() => URL.revokeObjectURL(revokeUrl!), 4000);
  }
}

function useCopyImage(
  src: string | undefined,
  imgRef?: RefObject<HTMLImageElement | null>,
): { status: CopyImageStatus; copy: () => Promise<void> } {
  const [status, setStatus] = useState<CopyImageStatus>("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearTimer();
    setStatus("idle");
  }, [clearTimer, src]);

  useEffect(() => clearTimer, [clearTimer]);

  const copy = useCallback(async () => {
    if (!src) return;
    try {
      await copyImageToClipboard(src, { imgElement: imgRef?.current });
      setStatus("copied");
      clearTimer();
      timerRef.current = setTimeout(() => {
        setStatus("idle");
        timerRef.current = null;
      }, 1000);
    } catch {
      setStatus("failed");
      clearTimer();
      timerRef.current = setTimeout(() => {
        setStatus("idle");
        timerRef.current = null;
      }, 1800);
    }
  }, [clearTimer, imgRef, src]);

  return { status, copy };
}

interface CopyImageButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onCopy"> {
  src: string;
  imgRef?: RefObject<HTMLImageElement | null>;
  showText?: boolean;
  size?: "sm" | "md";
  /** Controlled status + handler when shared with a parent copy shortcut (e.g. Lightbox). */
  status?: CopyImageStatus;
  onCopyImage?: () => void;
}

export function CopyImageButton({
  src,
  imgRef,
  showText = false,
  size = "sm",
  status: controlledStatus,
  onCopyImage,
  className,
  disabled = false,
  onClick,
  ...props
}: CopyImageButtonProps) {
  const labels = usePrimitiveLabels();
  const internal = useCopyImage(onCopyImage ? undefined : src, imgRef);
  const status = controlledStatus ?? internal.status;
  const trigger = onCopyImage ?? internal.copy;

  const currentLabel =
    status === "copied"
      ? labels.copied
      : status === "failed"
        ? labels.copyFailed
        : labels.copyImage;

  return (
    <span
      className={cn("ls-copy-wrap", className)}
      data-copied={status === "copied" ? "true" : undefined}
      data-failed={status === "failed" ? "true" : undefined}
    >
      <button
        type="button"
        disabled={disabled}
        aria-label={showText ? undefined : currentLabel}
        title={currentLabel}
        data-copied={status === "copied" ? "true" : undefined}
        data-failed={status === "failed" ? "true" : undefined}
        data-size={size}
        data-icon-only={!showText ? "true" : undefined}
        className="ls-copy-btn"
        onClick={(event) => {
          event.stopPropagation();
          onClick?.(event);
          if (event.defaultPrevented || disabled) return;
          void trigger();
        }}
        {...props}
      >
        <span className="ls-copy-btn__icon" aria-hidden="true">
          <DesktopIcon
            name={
              status === "copied"
                ? "check"
                : status === "failed"
                  ? "alert-circle"
                  : "copy"
            }
            size="sm"
          />
        </span>
        {showText ? (
          <span className="ls-copy-btn__label">{currentLabel}</span>
        ) : null}
      </button>

      <span
        role="status"
        aria-live="polite"
        className={cn("ls-copy-status", showText && "ls-sr-only")}
      >
        {status === "copied"
          ? labels.copied
          : status === "failed"
            ? labels.copyFailed
            : ""}
      </span>
    </span>
  );
}

export interface LightboxImage {
  src: string;
  alt: string;
}

interface ImageLightboxDialogProps {
  image: LightboxImage | null;
  /** Optional multi-image list enabling prev/next gallery switching (`←` / `→`). */
  gallery?: readonly LightboxImage[];
  onSelectImage?: (image: LightboxImage) => void;
  onClose: () => void;
}

export function ImageLightboxDialog({
  image,
  gallery,
  onSelectImage,
  onClose,
}: ImageLightboxDialogProps) {
  const labels = usePrimitiveLabels();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const transformRef = useRef<ReactZoomPanPinchContentRef | null>(null);

  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [checkerboard, setCheckerboard] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [internalIndex, setInternalIndex] = useState<number>(0);

  const items = useMemo<readonly LightboxImage[]>(() => {
    if (!image) return [];
    if (gallery && gallery.length > 0) {
      const idx = gallery.findIndex((item) => item.src === image.src);
      return idx >= 0 ? gallery : [image, ...gallery];
    }
    return [image];
  }, [gallery, image]);

  useEffect(() => {
    if (!image) return;
    const idx = items.findIndex((item) => item.src === image.src);
    setInternalIndex(idx >= 0 ? idx : 0);
  }, [image, items]);

  const activeImage = image ? (items[internalIndex] ?? image) : null;
  const hasGallery = items.length > 1;
  const { status, copy } = useCopyImage(activeImage?.src, imgRef);
  const animMs = prefersReducedMotion() ? 0 : 160;

  // Reset UI state whenever switching to a different image (TransformWrapper remounts via key).
  useEffect(() => {
    setScale(1);
    setRotation(0);
    setNaturalSize(null);
    setDragging(false);
  }, [activeImage?.src]);

  const computeActualSizeScale = useCallback((): number => {
    const img = imgRef.current;
    if (!img || !naturalSize || naturalSize.w <= 0) return 2;
    const rect = img.getBoundingClientRect();
    const baseWidth = scale > 0 ? rect.width / scale : rect.width;
    if (baseWidth <= 0) return 2;
    return clampZoom(naturalSize.w / baseWidth);
  }, [naturalSize, scale]);

  const resetView = useCallback(() => {
    setRotation(0);
    void transformRef.current?.resetTransform(animMs);
  }, [animMs]);

  const zoomIn = useCallback(() => {
    const step = scale >= 2 ? 0.5 : 0.25;
    void transformRef.current?.zoomIn(step, animMs);
  }, [animMs, scale]);

  const zoomOut = useCallback(() => {
    const step = scale > 2 ? 0.5 : 0.25;
    void transformRef.current?.zoomOut(step, animMs);
  }, [animMs, scale]);

  const toggleActualSize = useCallback(() => {
    const target = computeActualSizeScale();
    if (Math.abs(scale - target) < 0.08 && scale > 1.05) {
      void transformRef.current?.resetTransform(animMs);
    } else {
      void transformRef.current?.centerView(target, animMs);
    }
  }, [animMs, computeActualSizeScale, scale]);

  const rotateCw = useCallback(() => {
    setRotation((prev) => (prev + 90) % 360);
  }, []);

  const navigateGallery = useCallback(
    (delta: number) => {
      if (items.length <= 1) return;
      const nextIdx = (internalIndex + delta + items.length) % items.length;
      setInternalIndex(nextIdx);
      const nextImg = items[nextIdx];
      if (nextImg && onSelectImage) onSelectImage(nextImg);
    },
    [internalIndex, items, onSelectImage],
  );

  const handleDownload = useCallback(() => {
    if (!activeImage) return;
    void downloadImageFile(activeImage.src, activeImage.alt, imgRef.current);
  }, [activeImage]);

  // Cmd/Ctrl+C (or Edit -> Copy) while viewing an image copies the image itself.
  useEffect(() => {
    if (!activeImage) return undefined;
    const onCopy = (event: ClipboardEvent) => {
      const selected = window.getSelection()?.toString();
      if (selected) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      void copy();
    };
    window.addEventListener("copy", onCopy);
    return () => window.removeEventListener("copy", onCopy);
  }, [activeImage, copy]);

  // Lightbox-scoped keyboard shortcuts: +/-/0/1/R/Left/Right/Mod+S.
  useEffect(() => {
    if (!activeImage) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable
      ) {
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === "s") {
        event.preventDefault();
        handleDownload();
        return;
      }
      if (mod && (event.key === "+" || event.key === "=")) {
        event.preventDefault();
        zoomIn();
        return;
      }
      if (mod && event.key === "-") {
        event.preventDefault();
        zoomOut();
        return;
      }
      if (mod && event.key === "0") {
        event.preventDefault();
        resetView();
        return;
      }
      if (mod || event.altKey) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        resetView();
      } else if (event.key === "1") {
        event.preventDefault();
        toggleActualSize();
      } else if (event.key === "r" || event.key === "R") {
        event.preventDefault();
        rotateCw();
      } else if (event.key === "ArrowLeft" && hasGallery) {
        event.preventDefault();
        navigateGallery(-1);
      } else if (event.key === "ArrowRight" && hasGallery) {
        event.preventDefault();
        navigateGallery(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeImage,
    handleDownload,
    hasGallery,
    navigateGallery,
    resetView,
    rotateCw,
    toggleActualSize,
    zoomIn,
    zoomOut,
  ]);

  const zoomPercent = Math.round(scale * 100);
  const canPan = scale > 1.01;

  return (
    <Dialog
      open={Boolean(activeImage)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="lightbox"
    >
      <DialogHeader
        onClose={onClose}
        actions={
          activeImage ? (
            <div className="ls-lightbox-header-actions">
              {naturalSize ? (
                <span className="ls-lightbox-meta">
                  {naturalSize.w} × {naturalSize.h}
                </span>
              ) : null}
              {hasGallery ? (
                <span className="ls-lightbox-meta">
                  {internalIndex + 1} / {items.length}
                </span>
              ) : null}
              <CopyImageButton
                src={activeImage.src}
                imgRef={imgRef}
                status={status}
                onCopyImage={() => void copy()}
                showText
              />
              <button
                type="button"
                className="ls-btn"
                data-variant="ghost"
                data-size="sm"
                aria-label={labels.downloadImage}
                title={`${labels.downloadImage} (⌘S)`}
                onClick={handleDownload}
              >
                <DesktopIcon name="download" size="sm" />
                <span>{labels.downloadImage}</span>
              </button>
            </div>
          ) : null
        }
      >
        <DialogTitle>{activeImage?.alt || labels.image}</DialogTitle>
      </DialogHeader>
      <DialogBody className="ls-lightbox-body">
        {activeImage && (
          <div
            className="ls-lightbox-stage"
            data-checkerboard={checkerboard ? "true" : undefined}
            data-pannable={canPan ? "true" : undefined}
            data-dragging={dragging ? "true" : undefined}
          >
            {hasGallery ? (
              <button
                type="button"
                className="ls-lightbox-nav ls-lightbox-nav--prev"
                aria-label={labels.prevImage}
                title={labels.prevImage}
                onClick={() => navigateGallery(-1)}
              >
                <DesktopIcon name="chevron-left" size="md" />
              </button>
            ) : null}

            <TransformWrapper
              key={activeImage.src}
              ref={transformRef}
              initialScale={1}
              minScale={MIN_ZOOM}
              maxScale={MAX_ZOOM}
              centerOnInit
              centerZoomedOut
              limitToBounds
              smooth
              wheel={{ step: 0.16 }}
              pinch={{ step: 5 }}
              doubleClick={{ mode: "toggle", step: 1.5, animationTime: animMs }}
              panning={{ disabled: !canPan, velocityDisabled: false }}
              zoomAnimation={{ animationTime: animMs }}
              onTransform={(_, state) => setScale(state.scale)}
              onPanningStart={() => setDragging(true)}
              onPanningStop={() => setDragging(false)}
            >
              <TransformComponent
                disableStyleInjection
                wrapperClass="ls-lightbox-transform-wrapper"
                contentClass="ls-lightbox-frame"
              >
                <img
                  ref={imgRef}
                  src={activeImage.src}
                  alt={activeImage.alt}
                  draggable={false}
                  style={{
                    transform: `rotate(${rotation}deg)`,
                  }}
                  onLoad={(event) => {
                    const el = event.currentTarget;
                    if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                      setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
                    }
                  }}
                />
              </TransformComponent>
            </TransformWrapper>

            {hasGallery ? (
              <button
                type="button"
                className="ls-lightbox-nav ls-lightbox-nav--next"
                aria-label={labels.nextImage}
                title={labels.nextImage}
                onClick={() => navigateGallery(1)}
              >
                <DesktopIcon name="chevron-right" size="md" />
              </button>
            ) : null}

            <div
              className="ls-lightbox-toolbar"
              role="toolbar"
              aria-label={labels.previewImage}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="ls-lightbox-tool"
                aria-label={labels.zoomOut}
                title={labels.zoomOut}
                disabled={scale <= MIN_ZOOM + 0.001}
                onClick={zoomOut}
              >
                <DesktopIcon name="zoom-out" size="sm" />
              </button>
              <button
                type="button"
                className="ls-lightbox-zoom-readout"
                aria-label={labels.zoomReset}
                title={labels.zoomReset}
                onClick={resetView}
              >
                {zoomPercent}%
              </button>
              <button
                type="button"
                className="ls-lightbox-tool"
                aria-label={labels.zoomIn}
                title={labels.zoomIn}
                disabled={scale >= MAX_ZOOM - 0.001}
                onClick={zoomIn}
              >
                <DesktopIcon name="zoom-in" size="sm" />
              </button>
              <span className="ls-lightbox-divider" aria-hidden="true" />
              <button
                type="button"
                className="ls-lightbox-tool ls-lightbox-tool--text"
                aria-label={labels.actualSize}
                title={labels.actualSize}
                onClick={toggleActualSize}
              >
                1:1
              </button>
              <button
                type="button"
                className="ls-lightbox-tool"
                aria-label={labels.rotateImage}
                title={labels.rotateImage}
                onClick={rotateCw}
              >
                <DesktopIcon name="rotate-cw" size="sm" />
              </button>
              <button
                type="button"
                className="ls-lightbox-tool"
                data-active={checkerboard ? "true" : undefined}
                aria-pressed={checkerboard}
                aria-label={labels.toggleCheckerboard}
                title={labels.toggleCheckerboard}
                onClick={() => setCheckerboard((prev) => !prev)}
              >
                <DesktopIcon name="grid" size="sm" />
              </button>
            </div>
          </div>
        )}
      </DialogBody>
    </Dialog>
  );
}
