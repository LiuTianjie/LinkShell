import { useEffect, useLayoutEffect, useRef, type JSX } from "react";
import { useStore } from "zustand";
import {
  notifyOverlayLayout,
  registerOverlayOpen,
} from "../bridge/top-layer-registry";
import { DesktopIcon, type DesktopIconName } from "../icons";
import { usePrimitiveLabels } from "./labels";
import { dismissToast, toastStore, type ToastTone } from "./toast-store";

function isNativePopoverOpen(el: HTMLElement): boolean {
  try {
    return el.matches(":popover-open");
  } catch {
    return false;
  }
}

function toastToneIcon(tone: ToastTone): DesktopIconName | null {
  if (tone === "ok") return "check-circle";
  if (tone === "waiting") return "alert-triangle";
  if (tone === "danger") return "alert-circle";
  return null;
}

/**
 * Top-layer manual-popover toast stack (`popover="manual"`).
 *
 * macOS Metal Occlusion Invariant:
 * - Calls `showPopover()` ONLY while `toasts.length > 0`, and immediately calls
 *   `hidePopover()` as soon as `toasts.length === 0`.
 * - Registers an active overlay token only while open and invokes `notifyOverlayLayout()`
 *   on every toast stack change and host resize so `DesktopScreenSurface` punches an exact
 *   rounded cutout hole and restores full uncut geometry the instant toasts dismiss.
 */
export function ToastHost(): JSX.Element {
  const toasts = useStore(toastStore, (state) => state.toasts);
  const labels = usePrimitiveLabels();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const popoverShownRef = useRef(false);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);

  const hasToasts = toasts.length > 0;

  const syncPauseState = () => {
    if (hoveredRef.current || focusedRef.current) {
      toastStore.getState().pause();
    } else {
      toastStore.getState().resume();
    }
  };

  // Manage `popover="manual"` top-layer lifecycle strictly around non-empty stack.
  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    if (hasToasts) {
      if (typeof el.showPopover === "function" && !isNativePopoverOpen(el)) {
        try {
          el.showPopover();
          popoverShownRef.current = true;
        } catch {
          // Ignore InvalidStateError if already open or detached.
        }
      } else if (typeof el.showPopover === "function") {
        popoverShownRef.current = true;
      }
      return;
    }

    hoveredRef.current = false;
    focusedRef.current = false;
    if (
      typeof el.hidePopover === "function" &&
      (popoverShownRef.current || isNativePopoverOpen(el))
    ) {
      try {
        el.hidePopover();
      } catch {
        // Ignore InvalidStateError if already closed or detached.
      }
      popoverShownRef.current = false;
    }
  }, [hasToasts]);

  // Ensure unmount never leaks an open top-layer popover.
  useEffect(() => {
    const el = hostRef.current;
    return () => {
      if (
        el &&
        typeof el.hidePopover === "function" &&
        (popoverShownRef.current || isNativePopoverOpen(el))
      ) {
        try {
          el.hidePopover();
        } catch {
          // Ignore InvalidStateError during teardown.
        }
      }
      popoverShownRef.current = false;
      hoveredRef.current = false;
      focusedRef.current = false;
      notifyOverlayLayout();
    };
  }, []);

  // Synchronize explicit Metal overlay presence strictly while toasts are visible.
  useEffect(() => {
    if (!hasToasts) return undefined;
    return registerOverlayOpen("ls-toast-host");
  }, [hasToasts]);

  // Recompute Metal cutout hole rects on every stack count/item change and host resize.
  useLayoutEffect(() => {
    notifyOverlayLayout();
    const el = hostRef.current;
    if (!hasToasts || !el || typeof ResizeObserver !== "function") {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      notifyOverlayLayout();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [hasToasts, toasts]);

  return (
    <div
      ref={hostRef}
      popover="manual"
      role="status"
      aria-live="polite"
      aria-atomic="false"
      aria-label={labels.notifications}
      data-state={hasToasts ? "open" : "closed"}
      data-count={toasts.length}
      className="ls-toast-host"
      onPointerOver={() => {
        if (!hasToasts) return;
        hoveredRef.current = true;
        syncPauseState();
      }}
      onPointerOut={(event) => {
        if (hostRef.current?.contains(event.relatedTarget as Node | null)) {
          return;
        }
        hoveredRef.current = false;
        syncPauseState();
      }}
      onMouseEnter={() => {
        if (!hasToasts) return;
        hoveredRef.current = true;
        syncPauseState();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        syncPauseState();
      }}
      onFocusCapture={() => {
        if (!hasToasts) return;
        focusedRef.current = true;
        syncPauseState();
      }}
      onBlurCapture={(event) => {
        if (hostRef.current?.contains(event.relatedTarget as Node | null)) {
          return;
        }
        focusedRef.current = false;
        syncPauseState();
      }}
    >
      {toasts.map((toast) => {
        const iconName = toastToneIcon(toast.tone);
        return (
          <div
            key={toast.id}
            className="ls-toast"
            data-toast-id={toast.id}
            data-tone={toast.tone}
          >
            {iconName ? (
              <span className="ls-toast__icon" aria-hidden="true">
                <DesktopIcon name={iconName} size="sm" />
              </span>
            ) : null}
            <span className="ls-toast__message">{toast.message}</span>
            {toast.action ? (
              <button
                type="button"
                className="ls-toast__action"
                onClick={() => {
                  const onAction = toast.action?.onAction;
                  dismissToast(toast.id);
                  onAction?.();
                }}
              >
                {toast.action.label}
              </button>
            ) : null}
            <button
              type="button"
              className="ls-toast__dismiss"
              aria-label={labels.dismissToast}
              onClick={() => dismissToast(toast.id)}
            >
              <DesktopIcon name="close" size="xs" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
