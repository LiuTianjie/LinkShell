import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMermaidCacheForTests } from "@linkshell/client-core";
import { I18nProvider } from "../src/core";
import {
  MarkdownView,
  clearParsedMarkdownForTests,
} from "../src/features/session/MarkdownView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_FLOWCHART = [
  "核心数据流：",
  "",
  "```mermaid",
  "flowchart TD",
  "    A[GameSvr] --> B[操作统计和 Aim 序列]",
  "    A --> C[整局 FightRecords]",
  "```",
].join("\n");

async function waitForSelector<T extends Element>(
  root: ParentNode,
  selector: string,
  timeoutMs = 3000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

describe("MarkdownView Mermaid diagram rendering", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearMermaidCacheForTests();
    clearParsedMarkdownForTests();
    delete document.documentElement.dataset.theme;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete document.documentElement.dataset.theme;
    clearMermaidCacheForTests();
    clearParsedMarkdownForTests();
    vi.restoreAllMocks();
  });

  it("renders fenced mermaid flowcharts as inline SVG, toggles source, and opens lightbox preview", async () => {
    const onOpenImage = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownView text={SAMPLE_FLOWCHART} onOpenImage={onOpenImage} />
        </I18nProvider>,
      );
    });

    const svg = await waitForSelector<SVGSVGElement>(host, ".ls-mermaid-canvas > svg");
    expect(svg.textContent).toContain("GameSvr");
    expect(svg.textContent).toContain("FightRecords");
    expect(svg.innerHTML).not.toContain("foreignObject");

    // Clicking maximize opens lightbox with standalone base64 SVG data URI
    const zoomBtn = host.querySelector<HTMLButtonElement>('button[aria-label="放大查看"]')!;
    expect(zoomBtn).not.toBeNull();
    act(() => {
      zoomBtn.click();
    });
    expect(onOpenImage).toHaveBeenCalledTimes(1);
    const [src, alt] = onOpenImage.mock.calls[0]!;
    expect(src).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(alt).toMatch(/\.svg$/);

    // Toggling to Source tab shows code block and hides SVG canvas
    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>(".ls-mermaid-tab"));
    expect(tabs).toHaveLength(2);
    act(() => {
      tabs[1]!.click();
    });
    expect(host.querySelector(".ls-mermaid-canvas")).toBeNull();
    expect(host.querySelector("pre.ls-code-pre")?.textContent).toContain("flowchart TD");

    // Toggling back restores SVG immediately from cache
    act(() => {
      tabs[0]!.click();
    });
    expect(host.querySelector(".ls-mermaid-canvas > svg")).not.toBeNull();
  });

  it("keeps source view while streaming and renders SVG once streaming completes", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownView text={SAMPLE_FLOWCHART} streaming />
        </I18nProvider>,
      );
    });

    expect(host.querySelector(".ls-mermaid-block")?.getAttribute("data-mermaid-mode")).toBe("source");
    expect(host.querySelector(".ls-mermaid-canvas")).toBeNull();

    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownView text={SAMPLE_FLOWCHART} streaming={false} />
        </I18nProvider>,
      );
    });

    const svg = await waitForSelector<SVGSVGElement>(host, ".ls-mermaid-canvas > svg");
    expect(svg.textContent).toContain("GameSvr");
  });

  it("gracefully falls back to source code with a quiet notice on invalid Mermaid syntax", async () => {
    const broken = "```mermaid\nflowchart TD\n  A --> --> ???\n```";

    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownView text={broken} />
        </I18nProvider>,
      );
    });

    const errorBar = await waitForSelector<HTMLDivElement>(host, ".ls-mermaid-error-bar");
    expect(errorBar.textContent).toContain("图表语法有误");
    expect(host.querySelector("pre.ls-code-pre")?.textContent).toContain("A --> --> ???");
  });

  it("re-renders with dark theme colors when document data-theme changes", async () => {
    document.documentElement.dataset.theme = "light";

    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownView text={SAMPLE_FLOWCHART} />
        </I18nProvider>,
      );
    });

    const lightSvg = await waitForSelector<SVGSVGElement>(host, ".ls-mermaid-canvas > svg");
    expect(lightSvg.outerHTML).toContain("#ffffff");

    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const darkSvg = await waitForSelector<SVGSVGElement>(host, '.ls-mermaid-canvas > svg');
    await act(async () => {
      // Allow MutationObserver + async dark render to flush
      for (let i = 0; i < 20; i += 1) {
        if (host.querySelector(".ls-mermaid-canvas > svg")?.outerHTML.includes("#232320")) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    });
    expect(host.querySelector(".ls-mermaid-canvas > svg")?.outerHTML ?? darkSvg.outerHTML).toContain("#232320");
  });

  it("does not apply outer aspect-ratio to .ls-mermaid-canvas on tall flowcharts and binds intrinsic ratio/max-width tokens for the SVG", async () => {
    const tall = [
      "```mermaid",
      "flowchart TD",
      "  A[Day1 玩家状态：刚刚回流] --> B[步骤二：首日引导]",
      "  B --> C[步骤三：领取奖励]",
      "  C --> D[步骤四：首场对局]",
      "  D --> E[步骤五：次日留存]",
      "```",
    ].join("\n");

    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownView text={tall} />
        </I18nProvider>,
      );
    });

    const canvas = await waitForSelector<HTMLDivElement>(host, ".ls-mermaid-canvas");
    const svg = canvas.querySelector<SVGSVGElement>(":scope > svg");
    expect(svg).not.toBeNull();
    // Outer full-width canvas must never carry `aspect-ratio`, which inflates tall/narrow
    // diagrams with hundreds of pixels of blank space above and below the SVG.
    expect(canvas.style.aspectRatio).toBe("");
    expect(canvas.getAttribute("data-wide")).toBeNull();
    expect(canvas.style.getPropertyValue("--ls-mermaid-ratio")).toMatch(/^\d+\s*\/\s*\d+$/);
    expect(canvas.style.getPropertyValue("--ls-mermaid-max-w")).toMatch(/^\d+px$/);
  });

  it("marks wide horizontal flowcharts with data-wide without applying outer aspect-ratio", async () => {
    const wide = [
      "```mermaid",
      "flowchart LR",
      "  A[Step 1] --> B[Step 2] --> C[Step 3] --> D[Step 4] --> E[Step 5] --> F[Step 6] --> G[Step 7] --> H[Step 8]",
      "```",
    ].join("\n");

    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownView text={wide} />
        </I18nProvider>,
      );
    });

    const canvas = await waitForSelector<HTMLDivElement>(host, ".ls-mermaid-canvas");
    expect(canvas.getAttribute("data-wide")).toBe("true");
    expect(canvas.style.aspectRatio).toBe("");
    expect(canvas.style.getPropertyValue("--ls-mermaid-ratio")).toMatch(/^\d+\s*\/\s*\d+$/);
    expect(canvas.style.getPropertyValue("--ls-mermaid-max-w")).toMatch(/^\d+px$/);
  });
});
