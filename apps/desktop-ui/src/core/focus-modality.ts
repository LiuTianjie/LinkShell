const NAVIGATION_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F6",
]);

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has((target.type || "text").toLowerCase());
  }
  return false;
}

/**
 * Tracks whether the user is currently navigating via keyboard (`Tab` / arrow keys) or pointer.
 *
 * In Chromium / Electron, clicking a `<button>` (like a sidebar session row) focuses it without
 * `:focus-visible`, but switching windows (`Cmd+Tab`) or restoring focus after a dialog/popover
 * causes Chromium's built-in `:focus-visible` heuristic to unexpectedly paint a focus ring around
 * the previously mouse-clicked button. Gating `--ls-focus-outline` / `--ls-focus-ring` on
 * `:root[data-focus-modality="keyboard"]` prevents ghost focus boxes while preserving full WCAG AA
 * keyboard navigation focus indicators.
 */
export function installFocusModality(
  win: Window = window,
  doc: Document = document,
): () => void {
  const root = doc.documentElement;
  const setModality = (next: "pointer" | "keyboard") => {
    if (root.dataset.focusModality !== next) {
      root.dataset.focusModality = next;
    }
  };

  setModality("pointer");

  const onPointer = () => setModality("pointer");

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (!NAVIGATION_KEYS.has(event.key)) return;
    if (event.key !== "Tab" && isTextEditableTarget(event.target)) return;
    setModality("keyboard");
  };

  const pointerOpts: AddEventListenerOptions = { capture: true, passive: true };
  win.addEventListener("pointerdown", onPointer, pointerOpts);
  win.addEventListener("mousedown", onPointer, pointerOpts);
  win.addEventListener("touchstart", onPointer, pointerOpts);
  win.addEventListener("keydown", onKeyDown, true);

  return () => {
    win.removeEventListener("pointerdown", onPointer, pointerOpts);
    win.removeEventListener("mousedown", onPointer, pointerOpts);
    win.removeEventListener("touchstart", onPointer, pointerOpts);
    win.removeEventListener("keydown", onKeyDown, true);
  };
}
