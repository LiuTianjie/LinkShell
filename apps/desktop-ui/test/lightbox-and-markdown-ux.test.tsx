import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/core";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { ImageLightboxDialog } from "../src/features/session/ImageLightboxDialog";
import {
  CodeFence,
  MarkdownView,
  extractTableMarkdown,
  extractTableTsv,
} from "../src/features/session/MarkdownView";
import { formatSessionAsMarkdown } from "../src/features/session/session-helpers";

const SAMPLE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SAMPLE_PNG_2 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("Pro-grade ImageLightboxDialog, Markdown table/code UX & session export", () => {
  let container: HTMLDivElement;
  let root: Root;
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    writeTextMock = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock, write: vi.fn(async () => {}) },
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("supports zoom in/out, 1:1, rotation, checkerboard, keyboard shortcuts, and multi-image gallery navigation", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const onClose = vi.fn();
      const gallery = [
        { src: SAMPLE_PNG, alt: "Chart A" },
        { src: SAMPLE_PNG_2, alt: "Chart B" },
      ];

      act(() => {
        root.render(
          <I18nProvider>
            <ImageLightboxDialog image={gallery[0]!} gallery={gallery} onClose={onClose} />
          </I18nProvider>,
        );
      });

      const dialog = container.querySelector<HTMLDialogElement>("dialog.ls-dialog");
      expect(dialog?.getAttribute("data-size")).toBe("lightbox");
      expect(container.textContent).toContain("Chart A");
      expect(container.textContent).toContain("1 / 2");

      const zoomReadout = () =>
        container.querySelector<HTMLButtonElement>(".ls-lightbox-zoom-readout")!.textContent;
      expect(zoomReadout()).toBe("100%");

      // Zoom in button & keyboard "+" via react-zoom-pan-pinch
      const zoomInBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="放大"]')!;
      await act(async () => {
        zoomInBtn.click();
      });
      expect(zoomReadout()).toBe("125%");

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "+" }));
      });
      expect(zoomReadout()).toBe("150%");

      // Zoom out with "-"
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "-" }));
      });
      expect(zoomReadout()).toBe("125%");

      // Reset with "0"
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "0" }));
      });
      expect(zoomReadout()).toBe("100%");

      // Rotate 90° with "r"
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
      });
      const img = container.querySelector<HTMLImageElement>(".ls-lightbox-frame > img")!;
      expect(img.style.transform).toContain("rotate(90deg)");

      // Toggle checkerboard background
      const checkerBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="棋盘格"]')!;
      act(() => checkerBtn.click());
      expect(
        container.querySelector(".ls-lightbox-stage")?.getAttribute("data-checkerboard"),
      ).toBe("true");

      // Navigate to next image with ArrowRight (remounts TransformWrapper and resets zoom/rotation)
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      });
      expect(container.textContent).toContain("Chart B");
      expect(container.textContent).toContain("2 / 2");
      expect(zoomReadout()).toBe("100%");
      expect(container.querySelector<HTMLImageElement>(".ls-lightbox-frame > img")!.style.transform).toContain(
        "rotate(0deg)",
      );
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("extracts and copies Markdown tables as Excel-ready TSV and GFM Markdown", async () => {
    const md = [
      "| Tier | Model | AUC |",
      "| --- | --- | --- |",
      "| Tier 1 | Base | 0.879 |",
      "| Tier 2 | Denoised | 0.912 |",
    ].join("\n");

    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownView text={md} />
        </I18nProvider>,
      );
    });

    const table = container.querySelector<HTMLTableElement>("table")!;
    expect(table).toBeTruthy();
    expect(extractTableTsv(table)).toBe(
      "Tier\tModel\tAUC\nTier 1\tBase\t0.879\nTier 2\tDenoised\t0.912",
    );
    expect(extractTableMarkdown(table)).toBe(
      "| Tier | Model | AUC |\n| --- | --- | --- |\n| Tier 1 | Base | 0.879 |\n| Tier 2 | Denoised | 0.912 |",
    );

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".ls-md-table-btn"));
    expect(buttons).toHaveLength(2);

    await act(async () => {
      buttons[0]!.click();
    });
    expect(writeTextMock).toHaveBeenLastCalledWith(
      "Tier\tModel\tAUC\nTier 1\tBase\t0.879\nTier 2\tDenoised\t0.912",
    );

    await act(async () => {
      buttons[1]!.click();
    });
    expect(writeTextMock).toHaveBeenLastCalledWith(
      "| Tier | Model | AUC |\n| --- | --- | --- |\n| Tier 1 | Base | 0.879 |\n| Tier 2 | Denoised | 0.912 |",
    );
  });

  it("renders <br> inside Markdown tables as real line breaks without enabling raw HTML and separates copied cell lines", () => {
    const md = [
      "| 渠道 | 版本 / Tag | 说明 |",
      "| --- | --- | --- |",
      "| npm 包 | `@linkshell/mac@0.1.107`<br>`@linkshell/host@0.4.159`<br/>`linkshell-cli@0.10.168` | 保留 `<br>` 字面量 <script>alert(1)</script> |",
    ].join("\n");

    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownView text={md} />
        </I18nProvider>,
      );
    });

    const wrap = container.querySelector<HTMLElement>(".ls-md-table-wrap")!;
    expect(wrap.getAttribute("role")).toBe("region");
    expect(wrap.tabIndex).toBe(0);

    const cells = Array.from(container.querySelectorAll<HTMLTableCellElement>("tbody td"));
    expect(cells).toHaveLength(3);
    expect(cells[1]!.querySelectorAll("br")).toHaveLength(2);
    expect(cells[1]!.textContent).not.toContain("<br>");
    // Inline code `<br>` stays literal, while raw <script> is never rendered as an element.
    expect(cells[2]!.querySelector("code")?.textContent).toBe("<br>");
    expect(container.querySelector("script")).toBeNull();

    const table = container.querySelector<HTMLTableElement>("table")!;
    expect(extractTableTsv(table)).toContain(
      "@linkshell/mac@0.1.107 @linkshell/host@0.4.159 linkshell-cli@0.10.168",
    );
    expect(extractTableMarkdown(table)).toContain(
      "@linkshell/mac@0.1.107 @linkshell/host@0.4.159 linkshell-cli@0.10.168",
    );
  });

  it("toggles word-wrap in CodeFence and formats sessions cleanly as Markdown", () => {
    act(() => {
      root.render(
        <I18nProvider>
          <CodeFence code={"const veryLongLine = 'hello world';"} language="ts" />
        </I18nProvider>,
      );
    });

    const pre = container.querySelector<HTMLPreElement>(".ls-code-pre")!;
    const wrapBtn = container.querySelector<HTMLButtonElement>(".ls-code-wrap-btn")!;
    expect(pre.getAttribute("data-wrapped")).toBeNull();
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");

    act(() => wrapBtn.click());
    expect(pre.getAttribute("data-wrapped")).toBe("true");
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");

    const exported = formatSessionAsMarkdown("AUC 对比分析", "/Users/test/exp", [
      {
        id: "u1",
        kind: "user",
        seq: 1,
        ts: 1000,
        blocks: [{ type: "text", text: "画出 Tier 1-3 的 AUC 消融对比图" }],
      },
      {
        id: "a1",
        kind: "agent",
        seq: 2,
        ts: 2000,
        text: "已完成消融对比，去噪后 AUC 提升至 0.912。",
        streaming: false,
      },
    ]);
    expect(exported).toContain("# AUC 对比分析");
    expect(exported).toContain("> `/Users/test/exp`");
    expect(exported).toContain("## User\n\n画出 Tier 1-3 的 AUC 消融对比图");
    expect(exported).toContain("## Assistant\n\n已完成消融对比，去噪后 AUC 提升至 0.912。");
  });
});
