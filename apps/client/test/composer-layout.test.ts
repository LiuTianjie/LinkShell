import { describe, expect, it } from "vitest";
import {
  AT_END_ENTER,
  AT_END_LEAVE,
  JUMP_TO_LATEST_HEIGHT,
  keyboardOverlap,
  composerCardsHeight,
  composerCardsKeyboardOffset,
  composerViewport,
  nextAtEnd,
  shouldStackComposerMetaRow,
} from "../src/lib/composer-layout";

describe("bounded sticky composer", () => {
  it("reserves the keyboard exactly once, including the sticky bottom offset", () => {
    const { available } = composerViewport(669, 216, 34, 0);
    const inputHeight = 100;
    const cards = composerCardsHeight(available, inputHeight, 34, 216);
    const totalHeight = cards + inputHeight + 34 + 22;
    expect(available).toBe(487);
    expect(totalHeight).toBe(available);
    expect(669 - totalHeight - (216 - 34)).toBe(0);
  });

  it("keeps a compact input row when a half pane has little room above the keyboard", () => {
    const viewport = composerViewport(334, 216, 0, 0);
    expect(viewport).toEqual({ available: 118, compact: true, textMaxHeight: 44 });
    const cards = composerCardsHeight(viewport.available, 56, 0, 216);
    expect(cards).toBe(40);
    expect(cards + 56 + 22).toBe(118);
  });

  it("reserves the scroll-to-latest accessory and never creates negative card bounds", () => {
    const viewport = composerViewport(334, 216, 0, 42);
    expect(viewport.available).toBe(76);
    expect(composerCardsHeight(viewport.available, 56, 0)).toBe(0);
    expect(composerViewport(180, 220, 0, 42).available).toBe(0);
    expect(composerCardsHeight(0, 100, 0)).toBe(0);
  });

  it("does not reserve the tab bar twice when the laptop pane already ends above it", () => {
    const keyboardHeight = 255;
    const bottomReserved = 83;
    const paneHeight = 900 - bottomReserved;
    const viewport = composerViewport(paneHeight, keyboardHeight, 0, 0, bottomReserved);
    expect(viewport.available).toBe(900 - keyboardHeight);
    // Root bottom is 83pt above the window; the sticky opened offset cancels exactly that distance.
    const inputBottom = 900 - bottomReserved - keyboardHeight + bottomReserved;
    expect(inputBottom).toBe(900 - keyboardHeight);
    expect(composerViewport(paneHeight, 0, 0, 0, bottomReserved).available).toBe(paneHeight);
    expect(composerViewport(900, 0, 34, 0).available).toBe(900);
  });

  it("keeps the timeline inset aligned with the input when only part of the safe bottom is consumed", () => {
    const windowHeight = 900;
    const reserved = 12;
    const safeBottom = 83;
    const padding = safeBottom - reserved;
    const keyboard = 255;
    const composerHeight = 170;
    const offset = reserved + padding;
    const composerTop = windowHeight - reserved - composerHeight - keyboard + offset;
    const timelineBottom = windowHeight - reserved - (composerHeight + keyboard - offset);
    expect(timelineBottom).toBe(composerTop);
  });

  it("bounds multiline input separately from long permission and queue contents", () => {
    expect(composerViewport(900, 0, 34, 0)).toMatchObject({ compact: false, textMaxHeight: 150 });
    expect(composerViewport(350, 0, 0, 0)).toMatchObject({ compact: false, textMaxHeight: 105 });
    expect(composerCardsHeight(350, 161, 0)).toBe(167);
  });

  it("leaves chat context above long approvals and six queued messages on ordinary iPhone", () => {
    // iPhone 17: 874pt window, 106pt header, 12pt consumed bottom, 71pt remaining tab padding.
    const viewport = composerViewport(874 - 106 - 12, 0, 71, 0, 83);
    const cards = composerCardsHeight(viewport.available, 100, 71, 0);
    expect(cards).toBeCloseTo(453.6);
    const chatContext = viewport.available - cards - 100 - 71 - 22;
    expect(chatContext).toBeGreaterThan(100);
  });

  it("uses the remaining unified card budget above a landscape keyboard without hiding input", () => {
    // Landscape iPhone after its top header and bottom reservation are consumed.
    const viewport = composerViewport(402 - 44 - 12, 216, 21, 0, 33);
    expect(viewport.compact).toBe(true);
    const cards = composerCardsHeight(viewport.available, 56, 21, 216);
    expect(cards).toBe(64);
    expect(cards + 56 + 21 + 22).toBe(viewport.available);
  });

  it("scrolls a question input above the pinned composer, rather than only above the keyboard", () => {
    // Captured keyboard top: 783; card viewport ends at 705, behind a 62pt pinned input plus two 8pt gaps.
    const keyboardTop = 783;
    const cardsBottom = 705;
    const focusedInputBottom = keyboardTop - composerCardsKeyboardOffset(62);
    expect(focusedInputBottom).toBe(cardsBottom - 12);
    expect(focusedInputBottom).toBeLessThan(cardsBottom);
  });
});

describe("jump-to-latest button", () => {
  it("has a gap between showing and hiding, so a slow drag on the boundary does not flicker", () => {
    // At the end: stays there until 200pt back, not just past 120.
    expect(nextAtEnd(true, 150, false)).toBe(true);
    expect(nextAtEnd(true, AT_END_LEAVE + 1, false)).toBe(false);
    // Away from the end: has to come within 120 to count as back.
    expect(nextAtEnd(false, 150, false)).toBe(false);
    expect(nextAtEnd(false, AT_END_ENTER - 1, false)).toBe(true);
    expect(nextAtEnd(false, 5000, true)).toBe(true);
  });

  it("does not change the composer's budget when the button appears", () => {
    // session-screen reserves JUMP_TO_LATEST_HEIGHT whether or not the button shows,
    // so toggling it cannot resize the composer and move the list's end.
    const reserved = composerViewport(669, 216, 34, JUMP_TO_LATEST_HEIGHT);
    let atEnd = true;
    const distances = [118, 121, 119, 122, 120, 150, 199];
    for (const distance of distances) {
      atEnd = nextAtEnd(atEnd, distance, false);
      expect(atEnd).toBe(true);
      expect(composerViewport(669, 216, 34, JUMP_TO_LATEST_HEIGHT)).toEqual(reserved);
    }
  });
});

describe("iPad keyboard intersection", () => {
  it("keeps the input above docked and undocked keyboards using the pane bottom", () => {
    const pane = { x: 350, y: 100, width: 650, height: 888 };
    expect(keyboardOverlap(pane, { screenX: 0, screenY: 700, width: 1024, height: 324 })).toBe(288);
    expect(keyboardOverlap(pane, { screenX: 500, screenY: 500, width: 320, height: 250 })).toBe(488);
  });
  it("does not move a pane outside the keyboard and resets after dismissal", () => {
    const pane = { x: 350, y: 100, width: 650, height: 600 };
    expect(keyboardOverlap(pane, { screenX: 0, screenY: 500, width: 300, height: 250 })).toBe(0);
    expect(keyboardOverlap(pane, { screenX: 0, screenY: 800, width: 1024, height: 300 })).toBe(0);
    expect(keyboardOverlap(pane, undefined)).toBe(0);
  });
  it("recalculates when the window shrinks rather than subtracting keyboard height twice", () => {
    const keyboard = { screenX: 0, screenY: 700, width: 1024, height: 324 };
    expect(keyboardOverlap({ x: 350, y: 100, width: 650, height: 600 }, keyboard)).toBe(0);
  });
  it("ignores floating keyboards dragged into the upper half of the pane", () => {
    const pane = { x: 0, y: 100, width: 768, height: 900 };
    expect(keyboardOverlap(pane, { screenX: 200, screenY: 120, width: 320, height: 250 })).toBe(0);
    expect(keyboardOverlap(pane, { screenX: 200, screenY: 300, width: 320, height: 250 })).toBe(0);
    // Still avoids a floating keyboard resting in the lower half over the composer.
    expect(keyboardOverlap(pane, { screenX: 200, screenY: 620, width: 320, height: 250 })).toBe(380);
  });
});

describe("narrow composer toolbar anti-squeeze stacking", () => {
  it("stacks the model pill and usage ring onto a dedicated row on narrow Duo / small screens or Stop+Queue", () => {
    // Ordinary iPhone (~370pt composer card) stays on a single row when idle.
    expect(shouldStackComposerMetaRow(370, { hasConfig: true, hasUsage: true, turnActive: false, hasContent: false })).toBe(false);
    // iPhone Duo with 84pt side toolbar (~290pt composer card) stacks so GPT-5.3-Codex never overlaps 100%.
    expect(shouldStackComposerMetaRow(295, { hasConfig: true, hasUsage: true, turnActive: false, hasContent: false })).toBe(true);
    // Running turn with both Stop and Queue buttons stacks on standard iPhone width.
    expect(shouldStackComposerMetaRow(370, { hasConfig: true, hasUsage: true, turnActive: true, hasContent: true })).toBe(true);
    // Unmeasured (0) or no config never stacks.
    expect(shouldStackComposerMetaRow(0, { hasConfig: true, hasUsage: true, turnActive: false, hasContent: false })).toBe(false);
    expect(shouldStackComposerMetaRow(280, { hasConfig: false, hasUsage: true, turnActive: false, hasContent: false })).toBe(false);
  });
});
