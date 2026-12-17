import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type RefObject,
} from "react";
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

export type CopyImageStatus = "idle" | "copied" | "failed";

export function useCopyImage(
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

export interface CopyImageButtonProps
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

export interface ImageLightboxDialogProps {
  image: LightboxImage | null;
  onClose: () => void;
}

export function ImageLightboxDialog({ image, onClose }: ImageLightboxDialogProps) {
  const labels = usePrimitiveLabels();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const { status, copy } = useCopyImage(image?.src, imgRef);

  // Cmd/Ctrl+C (or Edit -> Copy) while viewing an image in the lightbox copies the image itself
  // whenever no text is selected.
  useEffect(() => {
    if (!image) return undefined;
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
  }, [copy, image]);

  return (
    <Dialog
      open={Boolean(image)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="lg"
    >
      <DialogHeader
        onClose={onClose}
        actions={
          image ? (
            <CopyImageButton
              src={image.src}
              imgRef={imgRef}
              status={status}
              onCopyImage={() => void copy()}
              showText
            />
          ) : null
        }
      >
        <DialogTitle>{image?.alt || labels.image}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        {image && (
          <div className="ls-lightbox-frame">
            <img ref={imgRef} src={image.src} alt={image.alt} />
          </div>
        )}
      </DialogBody>
    </Dialog>
  );
}
