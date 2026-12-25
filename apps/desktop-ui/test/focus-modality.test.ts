// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { installFocusModality } from "../src/core/focus-modality";

describe("installFocusModality", () => {
  let dispose: (() => void) | null = null;

  afterEach(() => {
    dispose?.();
    dispose = null;
    delete document.documentElement.dataset.focusModality;
    document.body.innerHTML = "";
  });

  it("defaults to pointer modality and switches to keyboard only on real navigation keys", () => {
    dispose = installFocusModality();
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    // OS shortcuts (Cmd+Tab, Cmd+Shift+4, Ctrl+K) must NOT trigger keyboard focus rings
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", metaKey: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    // Plain typing keys outside inputs do not trigger keyboard focus rings
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    // Tab activates keyboard modality
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");

    // Any pointer interaction immediately restores pointer modality
    window.dispatchEvent(new Event("pointerdown"));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");
  });

  it("ignores arrow/Home/End keys inside text inputs while still honoring Tab out of inputs", () => {
    dispose = installFocusModality();
    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");

    window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");
  });

  it("never flips back to keyboard modality when window blurs and regains focus", () => {
    dispose = installFocusModality();
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");
  });
});
