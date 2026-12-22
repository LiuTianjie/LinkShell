import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_VISIBILITY_EVENT } from "../src/bridge/desktop-bridge";
import {
  installWindowVisibility,
  isWindowVisible,
  resetWindowVisibilityForTests,
  useWindowVisible,
} from "../src/core/window-visibility";
import { useMinuteTick } from "../src/features/shell/shell-helpers";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let shellVisible = true;
let documentState: DocumentVisibilityState = "visible";

function setShellVisible(next: boolean): void {
  shellVisible = next;
  window.dispatchEvent(new CustomEvent(DESKTOP_VISIBILITY_EVENT, { detail: { visible: next } }));
}

function setDocumentState(next: DocumentVisibilityState): void {
  documentState = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("window visibility", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalDesktop = window.linkshellDesktop;

  beforeEach(() => {
    resetWindowVisibilityForTests();
    shellVisible = true;
    documentState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => documentState });
    window.linkshellDesktop = { shell: "electron", platform: "darwin", visible: () => shellVisible, postMessage: vi.fn() };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    resetWindowVisibilityForTests();
    delete (document as { visibilityState?: unknown }).visibilityState;
    if (originalDesktop) window.linkshellDesktop = originalDesktop;
    else delete window.linkshellDesktop;
  });

  function Probe() {
    return <span data-testid="probe">{useWindowVisible() ? "shown" : "hidden"}</span>;
  }

  it("follows the desktop event into the attribute and the hook", () => {
    installWindowVisibility();
    act(() => root.render(<Probe />));
    const html = document.documentElement;
    expect(container.textContent).toBe("shown");
    expect(html.hasAttribute("data-window-hidden")).toBe(false);

    act(() => setShellVisible(false));
    expect(isWindowVisible()).toBe(false);
    expect(html.getAttribute("data-window-hidden")).toBe("true");
    expect(container.textContent).toBe("hidden");

    act(() => setShellVisible(true));
    expect(html.hasAttribute("data-window-hidden")).toBe(false);
    expect(container.textContent).toBe("shown");
  });

  it("follows the document's own visibility in the browser shell", () => {
    delete window.linkshellDesktop;
    installWindowVisibility();
    act(() => root.render(<Probe />));
    act(() => setDocumentState("hidden"));
    expect(container.textContent).toBe("hidden");
    expect(document.documentElement.getAttribute("data-window-hidden")).toBe("true");
    act(() => setDocumentState("visible"));
    expect(container.textContent).toBe("shown");
  });

  it("starts hidden when the window was hidden before the page booted", () => {
    shellVisible = false;
    installWindowVisibility();
    expect(isWindowVisible()).toBe(false);
    expect(document.documentElement.getAttribute("data-window-hidden")).toBe("true");
  });

  it("stops the minute tick while hidden and catches up on show", () => {
    vi.useFakeTimers();
    installWindowVisibility();
    const renders: number[] = [];
    function Clock() {
      const tick = useMinuteTick();
      renders.push(tick);
      return <span>{tick}</span>;
    }
    act(() => root.render(<Clock />));
    const start = Number(container.textContent);
    act(() => vi.advanceTimersByTime(60_000));
    expect(Number(container.textContent)).toBe(start + 1);

    act(() => setShellVisible(false));
    const hiddenAt = Number(container.textContent);
    const rendersWhileHidden = renders.length;
    act(() => vi.advanceTimersByTime(10 * 60_000));
    expect(Number(container.textContent)).toBe(hiddenAt);
    expect(renders.length).toBe(rendersWhileHidden);

    act(() => setShellVisible(true));
    expect(Number(container.textContent)).toBe(hiddenAt + 1);
    act(() => vi.advanceTimersByTime(60_000));
    expect(Number(container.textContent)).toBe(hiddenAt + 2);
  });
});
