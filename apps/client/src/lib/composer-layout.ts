/**
 * Room for the "jump to latest" button above the composer. Reserved whenever the
 * timeline has items, shown or not: reserving it only while shown resized the
 * composer, which moved the list's end, which toggled the button again.
 */
export const JUMP_TO_LATEST_HEIGHT = 42;

export const COMPOSER_BUTTON_SIZE = 34;
export const COMPOSER_BOTTOM_GAP = 8;
export const COMPOSER_BOTTOM_PADDING = 8;

/** Within this distance of the end the list counts as at the end. */
export const AT_END_ENTER = 120;
/** It has to scroll this far back before the button appears; the gap stops it flickering on the boundary. */
export const AT_END_LEAVE = 200;

export function nextAtEnd(current: boolean, distanceFromEnd: number, fits: boolean) {
  if (fits) return true;
  return current ? distanceFromEnd <= AT_END_LEAVE : distanceFromEnd < AT_END_ENTER;
}

/** The sticky view shifts by keyboardHeight - keyboardOffset; reserve that space only once. */
export function composerViewport(height: number, keyboardHeight: number, bottomInset: number, accessoryHeight: number, keyboardOffset = bottomInset) {
  const available = Math.max(0, height - Math.max(0, keyboardHeight - keyboardOffset) - accessoryHeight);
  const compact = available - bottomInset < 220;
  const textMaxHeight = compact ? 44 : Math.max(44, Math.min(150, Math.floor((available - bottomInset) * 0.3)));
  return { available, compact, textMaxHeight };
}

/** Keep conversation context above closed-keyboard cards; a short keyboard viewport needs its full budget. */
export function composerCardsHeight(available: number, inputHeight: number, bottomInset: number, keyboardHeight = 0) {
  const remaining = Math.max(0, available - inputHeight - bottomInset - 22);
  return keyboardHeight > 0 ? remaining : Math.min(remaining, Math.max(0, available * 0.6));
}

/** Sticky positioning already cancels safe-bottom padding; only the pinned input and its gaps occlude cards. */
export function composerCardsKeyboardOffset(inputHeight: number) {
  return inputHeight + COMPOSER_BOTTOM_GAP + 8 + 12;
}

/** Use the pane's actual window position, including floating and undocked keyboards. */
export function keyboardOverlap(pane: { x: number; y: number; width: number; height: number }, keyboard?: { screenX: number; screenY: number; width: number; height: number }) {
  if (!keyboard || keyboard.height <= 0 || keyboard.width <= 0 || pane.height <= 0 || pane.width <= 0) return 0;
  if (keyboard.screenX >= pane.x + pane.width || keyboard.screenX + keyboard.width <= pane.x) return 0;
  if (keyboard.screenY + keyboard.height <= pane.y) return 0;
  // A floating keyboard dragged into the upper half of the pane does not occlude the bottom composer.
  const paneBottom = pane.y + pane.height;
  const keyboardBottom = keyboard.screenY + keyboard.height;
  const paneMidY = pane.y + pane.height / 2;
  const keyboardMidY = keyboard.screenY + keyboard.height / 2;
  if (keyboardBottom < paneBottom && keyboardMidY <= paneMidY) return 0;
  return Math.min(pane.height, Math.max(0, paneBottom - keyboard.screenY));
}

/**
 * Decides whether the composer's bottom action row is too narrow to hold the config chip,
 * context usage ring, and action buttons on a single line without cramping or clipping text
 * (e.g. iPhone Duo side-toolbar mode, Slide Over, small phones, or Stop + Queue active).
 */
export function shouldStackComposerMetaRow(
  composerWidth: number,
  options: { hasConfig: boolean; hasUsage: boolean; turnActive: boolean; hasContent: boolean },
): boolean {
  if (!options.hasConfig || composerWidth <= 0) return false;
  // The native attachment menu keeps its full-width touch target.
  const fixedButtons = 44 + 2 * COMPOSER_BUTTON_SIZE + (options.turnActive && options.hasContent ? COMPOSER_BUTTON_SIZE + 36 : 0);
  const usageWidth = options.hasUsage ? 58 : 0;
  const gapsAndPadding = 18 + (options.hasUsage ? 24 : 18) + (options.turnActive && options.hasContent ? 6 : 0);
  const minConfigChipWidth = 120;
  return composerWidth < fixedButtons + usageWidth + gapsAndPadding + minConfigChipWidth;
}
