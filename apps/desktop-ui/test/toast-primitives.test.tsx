import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type CSSProperties } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getOpenOverlayRects,
  hasOpenOverlay,
  subscribeOpenOverlay,
} from "../src/bridge/top-layer-registry";
import {
  Skeleton,
  SplitResizer,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  ToastHost,
  clearToasts,
  dismissToast,
  setPrimitiveLocale,
  showToast,
  toastStore,
} from "../src/primitives";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makePointerEvent(type: string, clientX: number): Event {
  if (typeof PointerEvent === "function") {
    return new PointerEvent(type, {
      bubbles: true,
      button: 0,
      clientX,
      pointerId: 1,
    });
  }
  const ev = new MouseEvent(type, {
    bubbles: true,
    button: 0,
    clientX,
  });
  Object.defineProperty(ev, "pointerId", { value: 1 });
  return ev;
}

describe("Stage 1 Foundation Primitives & Design Tokens", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearToasts();
    setPrimitiveLocale("zh");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      clearToasts();
      root.unmount();
    });
    container.remove();
    setPrimitiveLocale("zh");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ToastHost enforces macOS Metal occlusion guard: showPopover only when non-empty, immediate hidePopover when empty, exact hole tracking & layout sync", () => {
    const showSpy = vi.fn();
    const hideSpy = vi.fn();
    const proto = HTMLElement.prototype as HTMLElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    };
    const prevShow = proto.showPopover;
    const prevHide = proto.hidePopover;
    proto.showPopover = showSpy;
    proto.hidePopover = hideSpy;

    const overlayListener = vi.fn();
    const unsubscribe = subscribeOpenOverlay(overlayListener);

    try {
      act(() => {
        root.render(<ToastHost />);
      });

      const host = container.querySelector<HTMLElement>(".ls-toast-host")!;
      expect(host).not.toBeNull();
      expect(host.getAttribute("popover")).toBe("manual");
      expect(host.getAttribute("role")).toBe("status");
      expect(host.getAttribute("aria-live")).toBe("polite");
      expect(host.dataset.state).toBe("closed");

      // Empty stack MUST NOT call showPopover or claim a Metal overlay hole.
      expect(showSpy).not.toHaveBeenCalled();
      expect(hideSpy).not.toHaveBeenCalled();
      expect(hasOpenOverlay()).toBe(false);
      expect(getOpenOverlayRects()).toEqual([]);

      vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
        x: 780,
        y: 54,
        width: 300,
        height: 44,
        top: 54,
        left: 780,
        right: 1080,
        bottom: 98,
        toJSON: () => ({}),
      } as DOMRect);

      overlayListener.mockClear();

      let id1 = "";
      act(() => {
        id1 = showToast({ message: "会话已归档", tone: "ok" });
      });

      expect(showSpy).toHaveBeenCalledTimes(1);
      expect(hideSpy).not.toHaveBeenCalled();
      expect(host.dataset.state).toBe("open");
      expect(hasOpenOverlay()).toBe(true);
      expect(overlayListener).toHaveBeenCalled();
      expect(getOpenOverlayRects()).toEqual([
        expect.objectContaining({ x: 780, y: 54, width: 300, height: 44 }),
      ]);

      // Adding a 2nd toast triggers layout notification without re-invoking showPopover unnecessarily.
      overlayListener.mockClear();
      let id2 = "";
      act(() => {
        id2 = showToast({ message: "已复制路径" });
      });
      expect(showSpy).toHaveBeenCalledTimes(1);
      expect(overlayListener).toHaveBeenCalled();
      expect(container.querySelectorAll(".ls-toast")).toHaveLength(2);

      // Dismissing one toast keeps popover open.
      act(() => {
        dismissToast(id1);
      });
      expect(hideSpy).not.toHaveBeenCalled();
      expect(hasOpenOverlay()).toBe(true);
      expect(container.querySelectorAll(".ls-toast")).toHaveLength(1);

      // Dismissing the final toast immediately calls hidePopover and clears Metal overlay holes.
      act(() => {
        dismissToast(id2);
      });
      expect(hideSpy).toHaveBeenCalledTimes(1);
      expect(host.dataset.state).toBe("closed");
      expect(hasOpenOverlay()).toBe(false);
      expect(getOpenOverlayRects()).toEqual([]);
    } finally {
      unsubscribe();
      if (prevShow === undefined) delete proto.showPopover;
      else proto.showPopover = prevShow;
      if (prevHide === undefined) delete proto.hidePopover;
      else proto.hidePopover = prevHide;
    }
  });

  it("toastStore handles 3200ms/5000ms defaults, id deduplication, stack cap of 3, hover/focus pause, undo action, ariaNotify, and 3-language dismiss labels", () => {
    vi.useFakeTimers();

    const ariaNotifySpy = vi.fn();
    const doc = document as Document & {
      ariaNotify?: (message: string, options?: { priority?: "normal" | "high" }) => void;
    };
    const prevAriaNotify = doc.ariaNotify;
    doc.ariaNotify = ariaNotifySpy;

    try {
      act(() => {
        root.render(<ToastHost />);
      });

      // 1. Default 3200ms auto-dismiss + ariaNotify
      act(() => {
        showToast({ message: "设置已保存", tone: "ok" });
      });
      expect(ariaNotifySpy).toHaveBeenCalledWith("设置已保存", { priority: "normal" });
      expect(toastStore.getState().toasts).toHaveLength(1);

      act(() => {
        vi.advanceTimersByTime(3199);
      });
      expect(toastStore.getState().toasts).toHaveLength(1);

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(toastStore.getState().toasts).toHaveLength(0);

      // 2. Action toast defaults to 5000ms and invokes onAction + dismisses on click
      const onUndo = vi.fn();
      act(() => {
        showToast({
          message: "已删除会话",
          tone: "danger",
          action: { label: "撤销", onAction: onUndo },
        });
      });
      expect(ariaNotifySpy).toHaveBeenLastCalledWith("已删除会话", { priority: "high" });
      expect(toastStore.getState().toasts[0]?.durationMs).toBe(5000);

      act(() => {
        vi.advanceTimersByTime(4999);
      });
      expect(toastStore.getState().toasts).toHaveLength(1);

      const actionBtn = container.querySelector<HTMLButtonElement>(".ls-toast__action")!;
      expect(actionBtn.textContent).toBe("撤销");
      act(() => {
        actionBtn.click();
      });
      expect(onUndo).toHaveBeenCalledTimes(1);
      expect(toastStore.getState().toasts).toHaveLength(0);

      // 3. Deduplication by id updates in place without duplicating & resets timer
      act(() => {
        showToast({ id: "copy", message: "第一次复制", durationMs: 3200 });
      });
      act(() => {
        vi.advanceTimersByTime(2500);
        showToast({ id: "copy", message: "第二次复制", durationMs: 3200 });
      });
      expect(toastStore.getState().toasts).toHaveLength(1);
      expect(toastStore.getState().toasts[0]?.message).toBe("第二次复制");

      act(() => {
        vi.advanceTimersByTime(2500);
      });
      expect(toastStore.getState().toasts).toHaveLength(1);
      act(() => {
        vi.advanceTimersByTime(700);
      });
      expect(toastStore.getState().toasts).toHaveLength(0);

      // 4. Caps visible stack to 3 (evicts oldest)
      act(() => {
        showToast({ id: "t1", message: "第一条" });
        showToast({ id: "t2", message: "第二条" });
        showToast({ id: "t3", message: "第三条" });
        showToast({ id: "t4", message: "第四条" });
      });
      expect(toastStore.getState().toasts.map((t) => t.id)).toEqual(["t2", "t3", "t4"]);

      // 5. Pausing on hover & focus-within preserves remaining timer and resumes cleanly
      act(() => {
        clearToasts();
        showToast({ id: "hover-test", message: "悬停测试", durationMs: 3200 });
      });
      const host = container.querySelector<HTMLElement>(".ls-toast-host")!;
      act(() => {
        vi.advanceTimersByTime(2000);
        host.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      expect(toastStore.getState().paused).toBe(true);

      act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(toastStore.getState().toasts).toHaveLength(1);

      act(() => {
        host.dispatchEvent(
          new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }),
        );
      });
      expect(toastStore.getState().paused).toBe(false);

      act(() => {
        vi.advanceTimersByTime(1199);
      });
      expect(toastStore.getState().toasts).toHaveLength(1);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(toastStore.getState().toasts).toHaveLength(0);

      // 6. Focus-within pauses timer, and dismissing while focused resets pause for subsequent toasts
      act(() => {
        showToast({ id: "focus-test", message: "聚焦测试", durationMs: 3200 });
      });
      const dismissBtn = container.querySelector<HTMLButtonElement>(".ls-toast__dismiss")!;
      expect(dismissBtn.getAttribute("aria-label")).toBe("关闭提示");

      act(() => {
        setPrimitiveLocale("en");
      });
      expect(dismissBtn.getAttribute("aria-label")).toBe("Dismiss notification");

      act(() => {
        setPrimitiveLocale("ja");
      });
      expect(dismissBtn.getAttribute("aria-label")).toBe("通知を閉じる");

      act(() => {
        dismissBtn.focus();
      });
      expect(toastStore.getState().paused).toBe(true);
      act(() => {
        dismissBtn.click();
      });
      expect(toastStore.getState().toasts).toHaveLength(0);
      expect(toastStore.getState().paused).toBe(false);

      // Next toast auto-dismisses normally (not stuck paused)
      act(() => {
        showToast({ message: "下一条通知", durationMs: 3200 });
      });
      act(() => {
        vi.advanceTimersByTime(3200);
      });
      expect(toastStore.getState().toasts).toHaveLength(0);
    } finally {
      if (prevAriaNotify === undefined) delete doc.ariaNotify;
      else doc.ariaNotify = prevAriaNotify;
    }
  });

  it("SplitResizer mirrors data-collapse-armed='true' onto resolved paneSelector while dragging past threshold and cleans it up on un-arm, pointerup, and Escape", () => {
    const onResize = vi.fn();
    const onCollapse = vi.fn();

    act(() => {
      root.render(
        <div
          className="desktop-workbench"
          style={{ "--inspector-w": "400px" } as CSSProperties}
        >
          <aside className="desktop-inspector">
            <SplitResizer
              label="调整右侧栏宽度"
              orientation="vertical"
              side="start"
              size={400}
              min={280}
              max={720}
              defaultSize={400}
              cssVariable="--inspector-w"
              targetSelector=".desktop-workbench"
              paneSelector=".desktop-inspector"
              collapse={{ threshold: 200, onCollapse }}
              onResize={onResize}
            />
          </aside>
        </div>,
      );
    });

    const pane = container.querySelector<HTMLElement>(".desktop-inspector")!;
    const sash = container.querySelector<HTMLElement>('[role="separator"]')!;

    // 1. Drag past collapse threshold -> both handle and pane get data-collapse-armed="true"
    act(() => {
      sash.dispatchEvent(makePointerEvent("pointerdown", 800));
      sash.dispatchEvent(makePointerEvent("pointermove", 1040));
    });
    expect(sash.dataset.collapseArmed).toBe("true");
    expect(pane.dataset.collapseArmed).toBe("true");

    // 2. Drag back above threshold mid-drag -> pane data-collapse-armed clears immediately
    act(() => {
      sash.dispatchEvent(makePointerEvent("pointermove", 820));
    });
    expect(sash.dataset.collapseArmed).toBe("false");
    expect(pane.dataset.collapseArmed).toBeUndefined();

    // 3. Re-arm and cancel with Escape -> cleaned up without collapsing
    act(() => {
      sash.dispatchEvent(makePointerEvent("pointermove", 1050));
    });
    expect(pane.dataset.collapseArmed).toBe("true");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(sash.dataset.collapseArmed).toBeUndefined();
    expect(pane.dataset.collapseArmed).toBeUndefined();
    expect(onCollapse).not.toHaveBeenCalled();

    // 4. Arm and release with pointerup -> collapses and cleans up attribute
    act(() => {
      sash.dispatchEvent(makePointerEvent("pointerdown", 800));
      sash.dispatchEvent(makePointerEvent("pointermove", 1050));
    });
    expect(pane.dataset.collapseArmed).toBe("true");
    act(() => {
      sash.dispatchEvent(makePointerEvent("pointerup", 1050));
    });
    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(sash.dataset.collapseArmed).toBeUndefined();
    expect(pane.dataset.collapseArmed).toBeUndefined();
  });

  it("Segmented Tabs renders isolated sliding indicator element per TabList and Skeleton renders single-block and multi-line warm placeholders", () => {
    act(() => {
      root.render(
        <div>
          <Tabs defaultValue="a" variant="segmented">
            <TabList label="周期">
              <Tab value="a">7 天</Tab>
              <Tab value="b">30 天</Tab>
            </TabList>
            <TabPanel value="a">A</TabPanel>
            <TabPanel value="b">B</TabPanel>
          </Tabs>

          <Tabs defaultValue="x" variant="segmented">
            <TabList label="指标">
              <Tab value="x">Token</Tab>
              <Tab value="y">费用</Tab>
            </TabList>
            <TabPanel value="x">X</TabPanel>
            <TabPanel value="y">Y</TabPanel>
          </Tabs>

          <Tabs defaultValue="u" variant="underline">
            <TabList label="普通标签">
              <Tab value="u">变更</Tab>
            </TabList>
            <TabPanel value="u">U</TabPanel>
          </Tabs>

          <Skeleton width={160} height={24} radius="pill" className="custom-skel" />
          <Skeleton width="80%" height={14} radius="md" lines={3} />
        </div>,
      );
    });

    const segLists = container.querySelectorAll<HTMLElement>(
      '.ls-tab-list[data-variant="segmented"]',
    );
    expect(segLists).toHaveLength(2);
    for (const list of segLists) {
      const indicator = list.querySelector<HTMLElement>(".ls-tab-list__indicator");
      expect(indicator).not.toBeNull();
      expect(indicator?.getAttribute("aria-hidden")).toBe("true");
    }

    const underlineList = container.querySelector<HTMLElement>(
      '.ls-tab-list[data-variant="underline"]',
    )!;
    expect(underlineList.querySelector(".ls-tab-list__indicator")).toBeNull();

    const singleSkeleton = container.querySelector<HTMLElement>(".ls-skeleton.custom-skel")!;
    expect(singleSkeleton.getAttribute("aria-hidden")).toBe("true");
    expect(singleSkeleton.dataset.radius).toBe("pill");
    expect(singleSkeleton.style.inlineSize).toBe("160px");
    expect(singleSkeleton.style.blockSize).toBe("24px");

    const multiSkeleton = container.querySelector<HTMLElement>(".ls-skeleton-group")!;
    expect(multiSkeleton.getAttribute("aria-hidden")).toBe("true");
    expect(multiSkeleton.style.inlineSize).toBe("80%");
    const lines = multiSkeleton.querySelectorAll<HTMLElement>(".ls-skeleton--line");
    expect(lines).toHaveLength(3);
    expect(lines[0]?.dataset.radius).toBe("md");
    expect(lines[0]?.style.blockSize).toBe("14px");
  });

  it("enforces tokens.css and primitives.css contracts for brand ::selection, optical typography, anchor-scoped segmented tabs, collapse-armed feedback, toast top-layer, skeleton shimmer, and touch fallback", () => {
    const tokensCss = readFileSync(
      resolve(__dirname, "../src/styles/tokens.css"),
      "utf8",
    );
    const primitivesCss = readFileSync(
      resolve(__dirname, "../src/styles/primitives.css"),
      "utf8",
    );

    // 1. Brand ::selection aligned with theme.ts xterm selectionBackground
    expect(tokensCss).toContain("::selection");
    expect(tokensCss).toContain(
      "background: light-dark(rgba(172, 74, 45, 0.18), rgba(227, 132, 102, 0.24));",
    );
    expect(tokensCss).toContain("color: inherit;");

    // 2. Optical typography: balance/pretty + text-box strictly on pure Latin/numeric tokens
    expect(tokensCss).toContain("text-wrap: balance;");
    expect(tokensCss).toContain("text-wrap: pretty;");
    expect(primitivesCss).toContain("text-wrap: balance;");
    expect(primitivesCss).toContain("text-wrap: pretty;");
    expect(primitivesCss).toContain("text-box: trim-both cap alphabetic;");
    // Never apply text-box trim to CJK-capable labels
    expect(primitivesCss).not.toMatch(/\.ls-btn__label[^{]*\{[^}]*text-box:/);
    expect(primitivesCss).not.toMatch(/\.ls-tab__label[^{]*\{[^}]*text-box:/);

    // 3. SplitResizer collapse-armed feedback
    expect(primitivesCss).toContain('.ls-split-resizer[data-collapse-armed="true"]');
    expect(primitivesCss).toContain('[data-collapse-armed="true"]');
    expect(primitivesCss).toContain("opacity: 0.52;");
    expect(primitivesCss).toContain("transition: opacity var(--ls-dur-fast) var(--ls-ease-out);");

    // 4. CSS Anchor Positioning sliding segmented tabs with anchor-scope isolation
    expect(primitivesCss).toContain("anchor-scope: --ls-seg-active;");
    expect(primitivesCss).toContain(
      "@supports (anchor-name: --a) and (inset-block-start: anchor(top))",
    );
    expect(primitivesCss).toContain("position-anchor: --ls-seg-active;");
    expect(primitivesCss).toContain("transition-duration: var(--ls-dur-base);");
    expect(primitivesCss).toContain(
      "transition-timing-function: var(--ls-ease-move, var(--ls-ease-out));",
    );

    // 5. Toast top-layer geometry & discrete motion (bottom-right avoids covering page header actions)
    expect(primitivesCss).toContain(".ls-toast-host");
    expect(primitivesCss).toContain("inline-size: fit-content;");
    expect(primitivesCss).toContain("max-inline-size: min(400px, calc(100vw - 32px));");
    expect(primitivesCss).toContain("inset-block-end: 18px;");
    expect(primitivesCss).toContain("inset-inline-end: 18px;");

    // 6. Skeleton shimmer & reduced-motion static fallback
    expect(primitivesCss).toContain("@keyframes ls-skeleton-shimmer");
    expect(primitivesCss).toContain(".ls-skeleton::after");

    // 7. Touch / non-hover visibility fallback for hover-revealed copy button
    expect(primitivesCss).toContain("@media (hover: none)");
    expect(primitivesCss).toMatch(
      /@media\s*\(hover:\s*none\)\s*\{[\s\S]*?\.ls-copy-wrap\[data-reveal="hover"\]\s+\.ls-copy-btn\s*\{[\s\S]*?opacity:\s*1;/,
    );
  });
});
